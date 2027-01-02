import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import {
  type ProviderAuthState,
  type ProviderInstallState,
} from "@t3tools/contracts/providerSetup";
import { type ServerProvider } from "@t3tools/contracts/server";
import { vendorInstallerNote } from "@t3tools/client-runtime/provider-install";
import { plaintextStorageQuestion } from "@t3tools/client-runtime/provider-sign-in";
import { textDirection } from "@t3tools/shared/textDirection";
import { msg, plural, part as gtPart } from "gt-i18n";
import type { M } from "gt-i18n";
import { Copy } from "lucide";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as OnboardingApi from "../../services/OnboardingApi.ts";
import {
  Alert,
  Button,
  CopyButton,
  InlineButton,
  Input,
  LucideIcon,
  PlainButton,
  Toast,
} from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import { TerminalDrawer } from "../TerminalDrawer.ts";
import { ProviderIcon } from "../composer/providerIcons.ts";
import { PlaintextStorageChoice } from "../settings/AgentsProviderEditor.ts";
import {
  agentName,
  groupWelcomeAgents,
  installCommandFor,
  welcomeAgentState,
  type WelcomeAgentState,
} from "./welcomeLogic.ts";
import {
  agentSetupSteps,
  enqueueSetup,
  isAuthRunning,
  isInstallRunning,
  ownInstallState,
  type AgentSetupStep,
  type WelcomeSetupStep,
} from "./welcomeSetupLogic.ts";
import {
  authUpdates,
  CancelInstall,
  CopySignInText,
  deriveAgents,
  installUpdates,
  OpenSignInPage,
  PrepareAgent,
  RunSetupTerminal,
  SendSignIn,
  type SignInAnswer,
  StartSignIn,
  StopSignIn,
  TurnOnAgent,
  WaitAfterCopy,
  WelcomeAgentsEnvironment,
  WelcomeAgentsMessage,
  WelcomeAgentsModel,
} from "./welcomeAgentsState.ts";

type Msg = WelcomeAgentsMessage;
type H = Html.H<Msg>;

export const WelcomeAgentsProps = Schema.Struct({
  /** The computer this page sets up; null is the primary. */
  environmentId: Schema.NullOr(EnvironmentId),
  environment: Schema.NullOr(WelcomeAgentsEnvironment),
  /** The computer's name, or null for the primary, which the headline does not name. */
  computerLabel: Schema.NullOr(Schema.String),
  keybindings: ResolvedKeybindingsConfig,
  /** An agent to start setting up on arrival, as a chat banner's Set up asks. */
  setupInstanceId: Schema.NullOr(ProviderInstanceId),
});

export const WelcomeAgentsEvents = UiSchema.TaggedEnum({
  /** Providers settings, at one agent's instance when the button names one. */
  RequestedOpenProviderSettings: { instanceId: Schema.optional(ProviderInstanceId) },
  /** The agents' status should be read again, such as after a terminal closes. */
  RequestedRecheck: {},
});

const without = <A>(list: ReadonlyArray<A>, value: A) => list.filter((entry) => entry !== value);
const withOne = <A>(list: ReadonlyArray<A>, value: A) =>
  list.includes(value) ? list : [...list, value];
const omit = <V>(record: Readonly<Record<string, V>>, key: string) =>
  Object.fromEntries(Object.entries(record).filter(([candidate]) => candidate !== key));

const megabytes = (bytes: number) => Math.round(bytes / 1_000_000);

const NO_MARKS = { flowId: null, opened: false, copied: false };

export const WelcomeAgents = Html.component({
  name: "WelcomeAgents",
  props: WelcomeAgentsProps,
  model: WelcomeAgentsModel,
  message: WelcomeAgentsMessage,
  events: WelcomeAgentsEvents,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({
      moreOpen: null,
      terminalFor: null,
      actionError: null,
      queue: [],
      preparing: [],
      installs: {},
      installErrors: {},
      installLive: {},
      auth: {},
      authLoadErrors: {},
      signInBegun: [],
      startingSignIn: [],
      signInErrors: {},
      methods: {},
      marks: {},
      stepErrors: {},
      unopened: {},
      showCommand: [],
      otherWaysOpen: [],
      sending: [],
      codes: {},
      credentials: {},
      copied: [],
      attempts: {},
      bannerStarted: false,
    }),
    update: ($, message) => {
      const derived = deriveAgents($.props.environment, $.model.queue);
      const environmentId = $.props.environmentId;
      const providerOf = (instanceId: ProviderInstanceId) =>
        $.props.environment?.providers.find((provider) => provider.instanceId === instanceId);
      const m = messagesFor($.reads.i18n.locale);
      const runningFlow = (instanceId: ProviderInstanceId) => {
        const state = $.model.auth[instanceId];
        return state !== undefined && isAuthRunning(state) ? state.flowId : null;
      };
      const prepare = (instanceId: ProviderInstanceId) => {
        const provider = providerOf(instanceId);
        return PrepareAgent.make({
          environmentId,
          instanceId,
          setupModeLocked: provider === undefined ? false : derived.setupModeLocked(provider),
        });
      };
      const startSignIn = (
        instanceId: ProviderInstanceId,
        options: { readonly methodId: string | null; readonly stopFlowId: string | null },
      ) =>
        $.evolve({
          startingSignIn: (ids) => withOne(ids, instanceId),
          signInErrors: (errors) => omit(errors, instanceId),
        }).run(
          StartSignIn.make({
            environmentId,
            instanceId,
            methodId: options.methodId,
            attempt: $.model.attempts[instanceId] ?? 0,
            stopFlowId: options.stopFlowId,
          }),
        );
      const nextAttempt = (instanceId: ProviderInstanceId) => ({
        attempts: (attempts: Readonly<Record<string, number>>) => ({
          ...attempts,
          [instanceId]: (attempts[instanceId] ?? 0) + 1,
        }),
      });
      /** Queues agents in the order given and starts their installs at once. */
      const start = (instanceIds: ReadonlyArray<ProviderInstanceId>) => {
        const fresh = instanceIds.filter((id) => !$.model.preparing.includes(id));
        return $.evolve({
          queue: enqueueSetup($.model.queue, instanceIds),
          // An agent already queued keeps its Set up, including a sign-in handed to a terminal.
          signInBegun: (begun) =>
            begun.filter(
              (id) =>
                !instanceIds.some((started) => started === id) ||
                $.model.queue.some((queued) => queued === id),
            ),
          preparing: (preparing) => [...preparing, ...fresh],
          installs: (installs) =>
            Object.fromEntries(
              Object.entries(installs).filter(([id]) => !fresh.some((one) => one === id)),
            ),
          installErrors: (errors) =>
            Object.fromEntries(
              Object.entries(errors).filter(([id]) => !fresh.some((one) => one === id)),
            ),
        }).run(...fresh.map(prepare));
      };
      const terminalRun = (instanceId: ProviderInstanceId) => {
        const provider = providerOf(instanceId);
        const command = provider === undefined ? null : derived.terminalCommand(provider);
        const environment = $.props.environment;
        return command === null || environment === null || !environment.canOperateTerminal
          ? []
          : [RunSetupTerminal.make({ environmentId, instanceId, cwd: environment.cwd, command })];
      };
      const openTerminal = (instanceId: ProviderInstanceId) =>
        $.evolve({ actionError: null }).run(...terminalRun(instanceId));
      const send = (instanceId: ProviderInstanceId, answer: SignInAnswer) => {
        const flowId = $.model.auth[instanceId]?.flowId;
        if (flowId == null) return $.model;
        return $.evolve({
          sending: (ids) => withOne(ids, instanceId),
          stepErrors: (errors) => omit(errors, instanceId),
        }).run(SendSignIn.make({ environmentId, instanceId, flowId, answer }));
      };
      switch (message._tag) {
        case "ToggledMoreAgents":
          return $.evolve({ moreOpen: (open) => !(open ?? defaultMoreOpen($.props.environment)) });
        case "PressedSetUp":
          return start([message.instanceId]);
        case "PressedSetUpAll":
          return start(derived.toSetUp.map((provider) => provider.instanceId));
        case "RequestedBannerSetUp":
          return $.model.bannerStarted
            ? $.model
            : start([message.instanceId]).evolve({ bannerStarted: true });
        case "PressedRetryInstall":
          return $.model.preparing.includes(message.instanceId)
            ? $.model
            : start([message.instanceId]);
        case "PressedCancel": {
          const { instanceId } = message;
          const started = $.model.installs[instanceId];
          const flowId = runningFlow(instanceId);
          return $.evolve({
            queue: (queue) => without(queue, instanceId),
            preparing: (preparing) => without(preparing, instanceId),
            terminalFor: (open) => (open === instanceId ? null : open),
            ...nextAttempt(instanceId),
          }).run(
            Command.interrupt(PrepareAgent, { instanceId }),
            Command.interrupt(StartSignIn, { instanceId }),
            ...(started !== undefined && isInstallRunning(started) && started.operationId !== null
              ? [
                  CancelInstall.make({
                    environmentId,
                    instanceId,
                    operationId: started.operationId,
                  }),
                ]
              : []),
            ...(flowId === null
              ? []
              : [StopSignIn.make({ environmentId, instanceId, flowId, openTerminal: false })]),
          );
        }
        case "ToggledShowCommand":
          return $.evolve({
            showCommand: (shown) =>
              shown.includes(message.instanceId)
                ? without(shown, message.instanceId)
                : [...shown, message.instanceId],
          });
        case "StartedInstall":
          return $.evolve({
            installs: (installs) => ({ ...installs, [message.instanceId]: message.state }),
          });
        case "FinishedInstall":
          // A finished install leaves the row to the agent's status.
          return $.evolve({ installs: (installs) => omit(installs, message.instanceId) });
        case "FailedInstall":
          return $.evolve({
            installErrors: (errors) => ({ ...errors, [message.instanceId]: message.message }),
          });
        case "FailedTurnOn": {
          const provider = providerOf(message.instanceId);
          return $.send(
            Toast.Owner,
            Toast.add({
              id: `welcome-turn-on:${message.instanceId}`,
              variant: "error",
              title: m(
                msg`Could not turn on ${{ agent: provider === undefined ? message.instanceId : agentName(provider) }}`,
              ),
              description: message.message,
            }),
          );
        }
        case "FailedRunTerminal":
          return $.evolve({ actionError: message.message });
        case "FinishedPrepare":
          return $.evolve({ preparing: (preparing) => without(preparing, message.instanceId) });
        case "ReceivedInstallState":
          return $.evolve({
            installLive: (live) => ({ ...live, [message.instanceId]: message.state }),
          });
        case "ReceivedAuthState": {
          const { instanceId, state } = message;
          const marks = $.model.marks[instanceId];
          const newFlow = marks?.flowId !== state.flowId;
          return $.evolve({
            auth: (auth) => ({ ...auth, [instanceId]: state }),
            authLoadErrors: (errors) => omit(errors, instanceId),
            ...(newFlow
              ? {
                  marks: (all) => ({ ...all, [instanceId]: { ...NO_MARKS, flowId: state.flowId } }),
                  unopened: (all) => omit(all, instanceId),
                  stepErrors: (all) => omit(all, instanceId),
                }
              : {}),
          });
        }
        case "FailedLoadAuthState":
          return $.evolve({
            authLoadErrors: (errors) => ({ ...errors, [message.instanceId]: message.message }),
          });
        case "PressedRetryAuthState":
          return $.evolve({ authLoadErrors: (errors) => omit(errors, message.instanceId) });
        case "ReachedSignInStep": {
          // Starts the sign-in once per Set up, so the vendor's link is ready before Open.
          const { instanceId } = message;
          if ($.model.signInBegun.includes(instanceId)) return $.model;
          return startSignIn(instanceId, {
            methodId: $.model.methods[instanceId] ?? null,
            stopFlowId: null,
          }).evolve({ signInBegun: (begun) => withOne(begun, instanceId) });
        }
        case "FinishedAgents":
          return $.evolve({
            queue: (queue) => queue.filter((id) => !message.instanceIds.includes(id)),
          });
        case "SucceededStartSignIn": {
          const { instanceId, attempt, state } = message;
          const step = $.evolve({ startingSignIn: (ids) => without(ids, instanceId) });
          if (attempt === ($.model.attempts[instanceId] ?? 0)) {
            return step.evolve({ auth: (auth) => ({ ...auth, [instanceId]: state }) });
          }
          // The stop could not see this flow while it was starting, so stop it now.
          return isAuthRunning(state) && state.flowId !== null
            ? step.run(
                StopSignIn.make({
                  environmentId,
                  instanceId,
                  flowId: state.flowId,
                  openTerminal: false,
                }),
              )
            : step;
        }
        case "FailedStartSignIn": {
          const { instanceId, attempt } = message;
          const step = $.evolve({ startingSignIn: (ids) => without(ids, instanceId) });
          return attempt === ($.model.attempts[instanceId] ?? 0)
            ? step.evolve({
                signInErrors: (errors) => ({ ...errors, [instanceId]: message.message }),
              })
            : step;
        }
        case "PressedStartAgain":
          return startSignIn(message.instanceId, {
            methodId: $.model.methods[message.instanceId] ?? null,
            stopFlowId: null,
          });
        case "ToggledOtherWays":
          return $.evolve({
            otherWaysOpen: (open) =>
              open.includes(message.instanceId)
                ? without(open, message.instanceId)
                : [...open, message.instanceId],
          });
        case "PickedSignInMethod": {
          // Restarts the sign-in with another method; a running one stops first.
          const { instanceId, methodId } = message;
          return startSignIn(instanceId, {
            methodId,
            stopFlowId: runningFlow(instanceId),
          }).evolve({
            methods: (methods) => ({ ...methods, [instanceId]: methodId }),
            otherWaysOpen: (open) => without(open, instanceId),
          });
        }
        case "PressedUseTerminal": {
          // The sign-in goes to a terminal: the one in the app stops and does not start again.
          const { instanceId } = message;
          const flowId = runningFlow(instanceId);
          const step = $.evolve({
            signInBegun: (begun) => withOne(begun, instanceId),
            otherWaysOpen: (open) => without(open, instanceId),
            ...nextAttempt(instanceId),
          });
          return flowId === null
            ? step.run(...terminalRun(instanceId))
            : step.run(StopSignIn.make({ environmentId, instanceId, flowId, openTerminal: true }));
        }
        case "StoppedSignIn":
          return message.openTerminal ? openTerminal(message.instanceId) : $.model;
        case "FailedStopSignIn":
          return $.evolve({
            signInErrors: (errors) => ({ ...errors, [message.instanceId]: message.message }),
          });
        case "PressedOpenPage": {
          // Opens the page in the click itself; a consent the server asks for follows.
          const { instanceId, url } = message;
          const state = $.model.auth[instanceId];
          const interaction = state?.interaction;
          const consent =
            interaction?.type === "browser" && interaction.requiresConsent && state?.flowId
              ? [
                  SendSignIn.make({
                    environmentId,
                    instanceId,
                    flowId: state.flowId,
                    answer: {
                      _tag: "Respond",
                      interactionId: interaction.id,
                      response: Redacted.make({ type: "browser", action: "accept" }),
                    },
                  }),
                ]
              : [];
          return $.evolve({
            unopened: (all) => omit(all, instanceId),
            stepErrors: (all) => omit(all, instanceId),
          }).run(OpenSignInPage.make({ environmentId, instanceId, url }), ...consent);
        }
        case "OpenedPage": {
          const { instanceId } = message;
          return message.opened
            ? $.evolve({ marks: (all) => mark(all, instanceId, "opened") })
            : $.evolve({ unopened: (all) => ({ ...all, [instanceId]: message.url }) });
        }
        case "PressedCopyText":
          return $.evolve({ marks: (all) => mark(all, message.instanceId, message.mark) }).run(
            CopySignInText.make({
              instanceId: message.instanceId,
              text: message.text,
              code: message.mark === "copied",
            }),
          );
        case "CopiedText":
          return $.evolve({ copied: (ids) => withOne(ids, message.instanceId) }).run(
            WaitAfterCopy.make({ instanceId: message.instanceId }),
          );
        case "ResetCopied":
          return $.evolve({ copied: (ids) => without(ids, message.instanceId) });
        case "FailedCopyText":
          return $.send(
            Toast.Owner,
            Toast.add({
              id: `welcome-copy:${message.instanceId}`,
              variant: "error",
              title: message.code
                ? m(msg("Failed to copy the sign-in code to the clipboard."))
                : m(msg("Failed to copy text to the clipboard.")),
            }),
          );
        case "ChangedCode":
          return $.evolve({
            codes: (codes) => ({ ...codes, [message.instanceId]: Redacted.value(message.value) }),
          });
        case "SubmittedCode": {
          const { instanceId } = message;
          const code = ($.model.codes[instanceId] ?? "").trim();
          const state = $.model.auth[instanceId];
          if (code === "" || state === undefined) return $.model;
          const steps = agentSetupSteps({
            phase: "signIn",
            auth: state,
            marks: NO_MARKS,
            canAuthenticate: true,
          }).steps;
          const paste = steps.find((step) => step.kind === "pasteCode");
          if (paste?.kind !== "pasteCode") return $.model;
          const field = paste.via.type === "respond" ? paste.via.fields[0] : undefined;
          if (paste.via.type === "complete") {
            return send(instanceId, { _tag: "Complete", code: Redacted.make(code) });
          }
          return field === undefined
            ? $.model
            : send(instanceId, {
                _tag: "Respond",
                interactionId: paste.via.interactionId,
                response: Redacted.make({ type: "credentials", values: { [field.name]: code } }),
              });
        }
        case "ChangedCredential":
          return $.evolve({
            credentials: (all) => ({
              ...all,
              [message.instanceId]: {
                ...all[message.instanceId],
                [message.name]: Redacted.value(message.value),
              },
            }),
          });
        case "SubmittedCredentials": {
          const { instanceId } = message;
          const interaction = $.model.auth[instanceId]?.interaction;
          if (interaction?.type !== "credentials") return $.model;
          return send(instanceId, {
            _tag: "Respond",
            interactionId: interaction.id,
            response: Redacted.make({
              type: "credentials",
              values: $.model.credentials[instanceId] ?? {},
            }),
          });
        }
        case "ChosePlaintextStorage": {
          const { instanceId, allow } = message;
          const interaction = $.model.auth[instanceId]?.interaction;
          if (interaction?.type !== "plaintextStorage") return $.model;
          return send(instanceId, {
            _tag: "Respond",
            interactionId: interaction.id,
            response: Redacted.make({ type: "plaintextStorage", allow }),
          });
        }
        case "SucceededSendSignIn":
          return $.evolve({
            sending: (ids) => without(ids, message.instanceId),
            codes: (codes) => omit(codes, message.instanceId),
            credentials: (all) => omit(all, message.instanceId),
          });
        case "FailedSendSignIn":
          return $.evolve({
            sending: (ids) => without(ids, message.instanceId),
            stepErrors: (errors) => ({ ...errors, [message.instanceId]: message.message }),
          });
        case "PressedTurnOn":
          return $.run(TurnOnAgent.make({ environmentId, instanceId: message.instanceId }));
        case "PressedRunTerminal":
          return openTerminal(message.instanceId);
        case "SucceededRunTerminal":
          return $.evolve({ terminalFor: message.instanceId });
        case "RequestedCloseTerminal":
          return $.evolve({ terminalFor: null }).emit(WelcomeAgentsEvents.RequestedRecheck());
        case "PressedRecheck":
          return $.emit(WelcomeAgentsEvents.RequestedRecheck());
        case "PressedOpenSettings":
          return $.emit(
            WelcomeAgentsEvents.RequestedOpenProviderSettings({ instanceId: message.instanceId }),
          );
        case "PressedBrowseAcp":
          return $.emit(WelcomeAgentsEvents.RequestedOpenProviderSettings({}));
      }
    },
    subscriptions: ({ props, model }) => {
      const derived = deriveAgents(props.environment, model.queue);
      const environmentId = props.environmentId;
      const open =
        derived.openId === null
          ? undefined
          : derived.guided.find((provider) => provider.instanceId === derived.openId);
      const openAuth = open === undefined ? undefined : model.auth[open.instanceId];
      const finished = model.queue.filter((id) => !derived.needsWork(id));
      const banner = props.setupInstanceId;
      return [
        ...derived.guided.flatMap((provider) => {
          const id = provider.instanceId;
          return [
            provider.setup?.canInstall === true &&
              // The server picks the installer when watched; only a ChatGPT connection reports
              // runtime paths, so a switch to the CLI watches again.
              Subscription.make(
                `install:${id}`,
                [environmentId, id, provider.runtimePaths !== undefined],
                ([environment, instance]) => installUpdates(environment, instance),
              ),
            provider.setup?.canAuthenticate === true &&
              Subscription.make(
                `auth:${id}`,
                [environmentId, id, model.authLoadErrors[id] === undefined],
                ([environment, instance, loading]) =>
                  loading ? authUpdates(environment, instance) : Stream.empty,
              ),
          ];
        }),
        // apps/web starts the server's sign-in once its step is current and its state loaded.
        open !== undefined &&
          derived.stepOf(open) === "signIn" &&
          openAuth !== undefined &&
          !isAuthRunning(openAuth) &&
          !model.signInBegun.includes(open.instanceId) &&
          Subscription.make("begin-sign-in", open.instanceId, (instanceId) =>
            Stream.make(WelcomeAgentsMessage.ReachedSignInStep({ instanceId })),
          ),
        // A finished agent leaves the queue, so a later status change offers Set up again.
        finished.length > 0 &&
          Subscription.make("finished", finished, (instanceIds) =>
            Stream.make(WelcomeAgentsMessage.FinishedAgents({ instanceIds })),
          ),
        // A chat banner's Set up waits for the agent's status before it starts.
        banner !== null &&
          !model.bannerStarted &&
          derived.canSetUp &&
          derived.guided.some((provider) => provider.instanceId === banner) &&
          Subscription.make("banner-setup", banner, (instanceId) =>
            Stream.make(WelcomeAgentsMessage.RequestedBannerSetUp({ instanceId })),
          ),
      ];
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const environment = h.props.environment;
      const derived = deriveAgents(environment, model.queue);
      const groups = groupWelcomeAgents(environment?.providers ?? null);
      const canManage = environment?.canManageProviders === true;
      const canOperateTerminal = environment?.canOperateTerminal === true;
      const busy = h.isRunning(TurnOnAgent) || h.isRunning(RunSetupTerminal);
      const listsAgents = groups.guided.length > 0 || groups.found.length > 0;
      const showMore = model.moreOpen ?? defaultMoreOpen(environment);
      const everyAgent = [
        ...groups.guided,
        ...groups.found.map((entry) => entry.provider),
        ...groups.available.map((entry) => entry.provider),
      ];
      const notes = [
        !canOperateTerminal &&
        everyAgent.some((provider) => derived.terminalStepOf(provider) !== null)
          ? m(msg("This connection cannot control terminals."))
          : null,
        !canManage &&
        (derived.toSetUp.length > 0 ||
          everyAgent.some((provider) => derived.stateOf(provider) === "disabled"))
          ? m(msg("This connection cannot manage agents."))
          : null,
      ].filter((note) => note !== null);

      const settingsAction = (provider: ServerProvider, label: string) =>
        Button(h, {
          variant: "outline",
          size: "compact",
          onPress: WelcomeAgentsMessage.PressedOpenSettings({ instanceId: provider.instanceId }),
        })
          .attr("aria-label", m(msg`${{ action: label }}: ${{ agent: agentName(provider) }}`))
          .children(label);

      // One action per agent, the same in the list and in the grid.
      const actionFor = (provider: ServerProvider, state: WelcomeAgentState) => {
        const name = agentName(provider);
        if (state === "disabled") {
          return Button(h, {
            variant: "outline",
            size: "compact",
            disabled: !canManage || environment === null || busy,
            onPress: WelcomeAgentsMessage.PressedTurnOn({ instanceId: provider.instanceId }),
          })
            .attr("aria-label", m(msg`Turn on: ${{ agent: name }}`))
            .children(m(msg("Turn on")));
        }
        if (isBroken(provider)) {
          return settingsAction(
            provider,
            m(msg({ context: "verb, updates an agent CLI" })`Update`),
          );
        }
        const terminalStep = derived.terminalStepOf(provider);
        if (terminalStep !== null) {
          const label = terminalStep === "terminalSignIn" ? m(msg("Sign in")) : m(msg("Install"));
          return Button(h, {
            variant: "outline",
            size: "compact",
            disabled:
              model.terminalFor === provider.instanceId ||
              environment === null ||
              !canOperateTerminal ||
              busy,
            onPress: WelcomeAgentsMessage.PressedRunTerminal({ instanceId: provider.instanceId }),
          })
            .attr("aria-label", m(msg`${{ action: label }}: ${{ agent: name }}`))
            .children(Icons.terminal(h, 12), label);
        }
        return settingsAction(
          provider,
          state === "signIn"
            ? m(msg("Sign in"))
            : state === "attention"
              ? m(msg("Details"))
              : m(msg("Set up")),
        );
      };

      const AgentRow = (
        entry: { readonly provider: ServerProvider; readonly state: WelcomeAgentState },
        compact: boolean,
      ) => {
        const { provider, state } = entry;
        const broken = isBroken(provider)
          ? (provider.compatibilityAdvisory?.message ?? null)
          : null;
        const detail =
          compact || state === "ready" || state === "checking"
            ? null
            : state === "attention"
              ? (provider.unavailableReason ?? broken ?? provider.message ?? null)
              : (broken ?? provider.message ?? null);
        return AgentRowLayout(h, {
          provider,
          compact,
          detail,
          trailing:
            state === "ready"
              ? ReadyMark(h, m)
              : state === "checking"
                ? h.span.class("text-xs text-muted-foreground").children(m(msg("Checking…")))
                : actionFor(provider, state),
        });
      };

      const primaryId = model.queue.length === 0 ? (derived.toSetUp[0]?.instanceId ?? null) : null;
      const acpMark = (size: number) =>
        ProviderIcon(h, { driver: "acpRegistry", displayName: "ACP Registry", size });

      return h.div.children(
        Headline(h, m, {
          readyCount: groups.readyCount,
          computerLabel: h.props.computerLabel,
          action:
            derived.toSetUp.length > 1
              ? Button(h, {
                  variant: "outline",
                  size: "sm",
                  disabled:
                    !derived.canSetUp ||
                    derived.toSetUp.every((provider) => model.queue.includes(provider.instanceId)),
                  onPress: WelcomeAgentsMessage.PressedSetUpAll(),
                }).children(m(msg("Set up all")))
              : null,
        }),
        model.actionError === null
          ? null
          : Alert(h, { variant: "error", size: "sm" }).class("mt-4").children(model.actionError),
        h.div.class("mt-10 border-t border-border/60").children(
          h.section
            .attr("aria-label", m(msg("Agents")))
            .class("grid gap-x-10 border-b border-border/60 py-4 sm:grid-cols-[6rem_minmax(0,1fr)]")
            .children(
              h.h2.class("text-sm leading-10 text-muted-foreground").children(m(msg("Agents"))),
              h.div.class("min-w-0").children(
                ...groups.guided.map((provider) =>
                  SetupAgentRow(h, m, {
                    provider,
                    model,
                    environment,
                    phase: derived.stepOf(provider),
                    open: derived.openId === provider.instanceId,
                    waiting:
                      derived.openId !== provider.instanceId &&
                      model.queue.includes(provider.instanceId) &&
                      derived.needsWork(provider.instanceId),
                    primary: primaryId === provider.instanceId,
                    canSetUp: derived.canSetUp,
                    terminalAvailable:
                      canOperateTerminal && derived.terminalCommand(provider) !== null,
                    settingsAction: (label) => settingsAction(provider, label),
                  }),
                ),
                ...groups.found.map((entry) => AgentRow(entry, false)),
                groups.checking && groups.guided.length === 0 && groups.found.length === 0
                  ? h.p
                      .class("text-sm leading-10 text-muted-foreground")
                      .children(
                        m(
                          msg`Checking ${{ label: environment?.label ?? m(msg("this computer")) }}…`,
                        ),
                      )
                  : null,
                ...notes.map((note) =>
                  h.p.key(note).class("pl-8 text-xs text-muted-foreground").children(note),
                ),
                PlainButton(h, { onPress: WelcomeAgentsMessage.ToggledMoreAgents() })
                  .attr("aria-expanded", showMore ? "true" : "false")
                  .class("group flex min-h-10 w-full items-center gap-3 rounded-md text-left")
                  .children(
                    RowIcon(h).children(Icons.plus(h, 16)),
                    h.span
                      .class(
                        "text-sm group-hover:text-foreground",
                        listsAgents ? "text-muted-foreground" : "text-foreground",
                      )
                      .children(
                        listsAgents ? m(msg("Add more agents")) : m(msg("Set up an agent")),
                      ),
                    // apps/web's AgentLogoStack ends with the ACP Registry mark.
                    showMore
                      ? null
                      : h.span
                          .attr("aria-hidden", "true")
                          .class("flex items-center gap-2 opacity-60 grayscale")
                          .children(
                            groups.available.slice(0, 6).map((entry) =>
                              h.span.key(entry.provider.instanceId).children(
                                ProviderIcon(h, {
                                  driver: entry.provider.driver,
                                  displayName: agentName(entry.provider),
                                  size: 14,
                                }),
                              ),
                            ),
                            h.span.key("acp-registry").children(acpMark(14)),
                          ),
                    h.span
                      .class("ml-auto text-muted-foreground", showMore ? "rotate-180" : "")
                      .children(Icons.chevronDown(h, 16)),
                  ),
                showMore
                  ? h.div
                      .class("grid grid-cols-1 gap-x-8 sm:grid-cols-2")
                      .children(groups.available.map((entry) => AgentRow(entry, true)))
                  : null,
                showMore
                  ? h.div.class("flex min-h-9 items-center gap-3").children(
                      RowIcon(h).children(acpMark(16)),
                      h.span
                        .class("min-w-0 flex-1 text-sm text-muted-foreground")
                        .children(m(msg("More agents in the ACP Registry"))),
                      Button(h, {
                        variant: "outline",
                        size: "compact",
                        disabled: !canManage,
                        onPress: WelcomeAgentsMessage.PressedBrowseAcp(),
                      }).children(m(msg("Browse"))),
                    )
                  : null,
                model.terminalFor === null || environment === null
                  ? null
                  : h.div
                      .attr("aria-label", m(msg("Setup terminal")))
                      .class(
                        "mt-3 flex h-72 min-h-0 flex-col overflow-hidden rounded-lg border border-border",
                      )
                      .children(
                        TerminalDrawer(h, {
                          key: `setup:${model.terminalFor}`,
                          props: {
                            threadId: OnboardingApi.WELCOME_TERMINAL_THREAD_ID,
                            cwd: environment.cwd,
                            keybindings: h.props.keybindings,
                          },
                          onEmit: (event) =>
                            event._tag === "RequestedClose"
                              ? WelcomeAgentsMessage.RequestedCloseTerminal()
                              : undefined,
                        }),
                      ),
                model.terminalFor === null
                  ? null
                  : h.div
                      .class("mt-2 flex items-center gap-2 text-xs text-muted-foreground")
                      .children(
                        h.span
                          .class("min-w-0 flex-1")
                          .children(m(msg("Review the command, then press Enter to run it."))),
                        Button(h, {
                          variant: "outline",
                          size: "compact",
                          onPress: WelcomeAgentsMessage.PressedRecheck(),
                        }).children(m(msg("Check again"))),
                        Button(h, {
                          variant: "ghost-muted",
                          size: "compact",
                          onPress: WelcomeAgentsMessage.RequestedCloseTerminal(),
                        }).children(m(msg("Close"))),
                      ),
              ),
            ),
        ),
      );
    },
  })
  .pipe(
    Component.provide(PrepareAgent.layer),
    Component.provide(CancelInstall.layer),
    Component.provide(StartSignIn.layer),
    Component.provide(StopSignIn.layer),
    Component.provide(SendSignIn.layer),
    Component.provide(OpenSignInPage.layer),
    Component.provide(TurnOnAgent.layer),
    Component.provide(RunSetupTerminal.layer),
  );

const mark = (
  all: Readonly<
    Record<string, typeof NO_MARKS | { flowId: string | null; opened: boolean; copied: boolean }>
  >,
  instanceId: string,
  which: "opened" | "copied",
) => ({ ...all, [instanceId]: { ...(all[instanceId] ?? NO_MARKS), [which]: true } });

/** Opened once the finished checks find nothing, since adding an agent is then the task. */
const defaultMoreOpen = (environment: WelcomeAgentsEnvironment | null) => {
  if (environment === null) return false;
  const groups = groupWelcomeAgents(environment.providers);
  return !groups.checking && groups.found.length === 0 && groups.guided.length === 0;
};

const isBroken = (provider: ServerProvider) =>
  provider.installed && provider.compatibilityAdvisory?.status === "broken";

// Rows share one icon column, so names, checkboxes, and steps line up down the page.
const RowIcon = (h: H) =>
  h.span.class("flex size-5 shrink-0 items-center justify-center text-muted-foreground");

const ReadyMark = (h: H, m: M) =>
  h.span
    .class("inline-flex items-center gap-1.5 text-xs font-medium text-success-foreground")
    .children(Icons.check(h, 13), m(msg({ context: "agent status" })`Ready`));

/** apps/web's AgentRowLayout: icon, name, a detail line, and what sits at the end. */
const AgentRowLayout = (
  h: H,
  options: {
    readonly provider: ServerProvider;
    readonly detail: View.Input<Msg>;
    readonly trailing: View.Input<Msg>;
    readonly compact?: boolean;
  },
) => {
  const name = agentName(options.provider);
  const compact = options.compact === true;
  return h.div
    .key(options.provider.instanceId)
    .class("flex items-center gap-3", compact ? "min-h-9" : "min-h-10 py-1")
    .children(
      RowIcon(h).children(
        ProviderIcon(h, {
          driver: options.provider.driver,
          displayName: name,
          size: compact ? 16 : 18,
        }),
      ),
      h.div
        .class("min-w-0 flex-1")
        .children(
          h.span
            .class("block truncate text-sm text-foreground", compact ? "" : "font-medium")
            .children(name),
          options.detail
            ? h.div
                .class("line-clamp-2 text-xs leading-relaxed break-words text-muted-foreground")
                .children(options.detail)
            : null,
        ),
      h.div.class("shrink-0").children(options.trailing),
    );
};

/** apps/web's WelcomeHeadline: a bright first sentence and a muted second one. */
const Headline = (
  h: H,
  m: M,
  options: {
    readonly readyCount: number;
    readonly computerLabel: string | null;
    readonly action: View.Input<Msg>;
  },
) => {
  const count = options.readyCount;
  const [bright, muted] =
    count > 0
      ? [
          m(msg("You're set.")),
          m(
            msg`${plural(
              { count },
              {
                one: gtPart`${{ count }} agent ready.`,
                other: gtPart`${{ count }} agents ready.`,
              },
            )}`,
          ),
        ]
      : [
          options.computerLabel === null
            ? m(msg("Set up your agents."))
            : m(msg`Set up your agents on ${{ computer: options.computerLabel }}.`),
          m(msg("Install, sign in, paste a code.")),
        ];
  return h.div
    .class("flex flex-wrap items-center justify-between gap-3")
    .children(
      h.h1
        .class("text-2xl font-semibold tracking-tight text-foreground")
        .children(bright, " ", h.span.class("text-muted-foreground").children(muted)),
      options.action,
    );
};

const InstallProgressText = (m: M, install: ProviderInstallState | null) =>
  install === null || install.totalBytes === null
    ? m(msg("Installing…"))
    : m(
        msg`Installing · ${{ downloaded: megabytes(install.downloadedBytes) }} of ${{ total: megabytes(install.totalBytes) }} MB`,
      );

/**
 * apps/web's SetupAgentRow: closed, one line with a status and an action; open, the numbered
 * steps to set the agent up, with one main action on the current step.
 */
const SetupAgentRow = (
  h: H,
  m: M,
  options: {
    readonly provider: ServerProvider;
    readonly model: WelcomeAgentsModel;
    readonly environment: WelcomeAgentsEnvironment | null;
    readonly phase: WelcomeSetupStep;
    readonly open: boolean;
    readonly waiting: boolean;
    readonly primary: boolean;
    readonly canSetUp: boolean;
    readonly terminalAvailable: boolean;
    readonly settingsAction: (label: string) => View.Content<Msg>;
  },
) => {
  const { provider, model, phase } = options;
  const instanceId = provider.instanceId;
  const name = agentName(provider);
  const started = model.installs[instanceId];
  const install =
    started === undefined ? null : ownInstallState(started, model.installLive[instanceId]);
  const auth = model.auth[instanceId] ?? null;
  const state = welcomeAgentState(provider);

  if (!options.open) {
    const installing = isInstallRunning(install);
    const installedLine =
      phase === "signIn" || phase === "terminalSignIn"
        ? m(msg("Installed · up next"))
        : m(msg({ context: "agent setup status" })`Up next`);
    const detail =
      state === "ready"
        ? (provider.auth.label ?? null)
        : installing
          ? InstallProgressText(m, install)
          : phase === "done"
            ? (provider.compatibilityAdvisory?.message ??
              provider.unavailableReason ??
              provider.message ??
              null)
            : phase === "wait"
              ? m(msg("Checking…"))
              : options.waiting
                ? installedLine
                : m(msg("Not set up"));
    const trailing =
      state === "ready"
        ? ReadyMark(h, m)
        : options.waiting
          ? null
          : phase === "done"
            ? options.settingsAction(
                isBroken(provider)
                  ? m(msg({ context: "verb, updates an agent CLI" })`Update`)
                  : m(msg("Details")),
              )
            : phase === "wait"
              ? null
              : Button(h, {
                  variant: options.primary ? "default" : "outline",
                  size: "compact",
                  disabled: !options.canSetUp,
                  onPress: WelcomeAgentsMessage.PressedSetUp({ instanceId }),
                })
                  .attr("aria-label", m(msg`Set up ${{ agent: name }}`))
                  .children(m(msg("Set up")));
    return AgentRowLayout(h, { provider, detail, trailing });
  }

  const marks = model.marks[instanceId] ?? NO_MARKS;
  const { steps, current } = agentSetupSteps({
    phase,
    auth,
    marks,
    canAuthenticate: provider.setup?.canAuthenticate === true,
  });
  const shown = Math.min(current, steps.length - 1);
  const statusOf = (index: number) =>
    index < current ? "done" : index === current ? "current" : "todo";
  return h.div.key(instanceId).children(
    AgentRowLayout(h, {
      provider,
      detail: h.span.class("inline-flex items-center gap-2").children(
        m(msg`Step ${{ step: shown + 1 }} of ${{ total: steps.length }}`),
        h.span
          .attr("aria-hidden", "true")
          .class("inline-flex gap-0.5")
          .children(
            steps.map((step, index) =>
              h.span
                .key(step.kind)
                .class(
                  "h-0.5 w-4 rounded-full",
                  index < current
                    ? "bg-success"
                    : index === current
                      ? "bg-foreground"
                      : "bg-border",
                ),
            ),
          ),
      ),
      trailing: Button(h, {
        variant: "outline",
        size: "compact",
        onPress: WelcomeAgentsMessage.PressedCancel({ instanceId }),
      })
        .attr("aria-label", m(msg`Cancel setup: ${{ agent: name }}`))
        .children(m(msg("Cancel"))),
    }),
    h.ol.class("mb-3 ml-8 grid gap-3 pt-1").children(
      steps.map((step, index) => {
        const status = statusOf(index);
        return h.li
          .key(step.kind)
          .attr("aria-current", status === "current" ? "step" : undefined)
          .class("flex gap-3 text-sm", status === "todo" ? "opacity-45" : "")
          .children(
            h.span
              .class(
                "flex size-5 shrink-0 items-center justify-center rounded-full text-xs tabular-nums",
                status === "done"
                  ? "text-success-foreground"
                  : status === "current"
                    ? "bg-foreground font-semibold text-background"
                    : "border border-border text-muted-foreground",
              )
              .children(status === "done" ? Icons.check(h, 13) : String(index + 1)),
            h.div.class("min-w-0 flex-1").children(
              StepBody(h, m, {
                step,
                status,
                provider,
                model,
                environment: options.environment,
                install,
                auth,
                canSetUp: options.canSetUp,
                terminalAvailable: options.terminalAvailable,
              }),
            ),
          );
      }),
    ),
  );
};

const StepTitle = (h: H, done: boolean) =>
  h.p.class("leading-5 text-foreground", done ? "font-normal" : "font-medium");
const StepText = (h: H) => h.p.class("mt-0.5 text-muted-foreground");
const StepActions = (h: H) => h.div.class("mt-2 flex flex-wrap items-center gap-x-3 gap-y-2");
const StepAlert = (h: H) => h.p.attr("role", "alert").class("mt-0.5 text-destructive");

const StepBody = (
  h: H,
  m: M,
  options: {
    readonly step: AgentSetupStep;
    readonly status: "done" | "current" | "todo";
    readonly provider: ServerProvider;
    readonly model: WelcomeAgentsModel;
    readonly environment: WelcomeAgentsEnvironment | null;
    readonly install: ProviderInstallState | null;
    readonly auth: ProviderAuthState | null;
    readonly canSetUp: boolean;
    readonly terminalAvailable: boolean;
  },
): View.Input<Msg> => {
  const { step, status, provider, model, auth } = options;
  const instanceId = provider.instanceId;
  const name = agentName(provider);
  const done = status === "done";
  const current = status === "current";
  const sending = model.sending.includes(instanceId);
  const disabled = !options.canSetUp || sending;
  const unopenedUrl = model.unopened[instanceId] ?? null;
  const unopenedMessage = m(
    msg("Could not open the sign-in page. Copy the link and open it in your browser."),
  );
  const shownError =
    (unopenedUrl === null ? null : unopenedMessage) ??
    model.stepErrors[instanceId] ??
    model.signInErrors[instanceId] ??
    null;
  const errorLine =
    shownError === null
      ? null
      : h.p.attr("role", "alert").class("mt-1 text-xs text-destructive").children(shownError);
  const copied = model.copied.includes(instanceId);
  const copyLink =
    unopenedUrl === null
      ? null
      : Button(h, {
          variant: "outline",
          size: "compact",
          onPress: WelcomeAgentsMessage.PressedCopyText({
            instanceId,
            text: unopenedUrl,
            mark: "opened",
          }),
        }).children(
          copied ? Icons.check(h, 12) : LucideIcon(h, Copy, { size: 12 }),
          m(msg("Copy link")),
        );
  const otherWays = current ? OtherWaysToSignIn(h, m, { ...options, disabled }) : null;
  const marks = model.marks[instanceId] ?? NO_MARKS;
  const openButton = (url: string, host: string) =>
    marks.opened
      ? InlineButton(h, {
          tone: "muted",
          onPress: WelcomeAgentsMessage.PressedOpenPage({ instanceId, url }),
        }).children(m(msg("Open again")))
      : Button(h, {
          variant: "default",
          size: "compact",
          disabled,
          onPress: WelcomeAgentsMessage.PressedOpenPage({ instanceId, url }),
        }).children(m(msg`Open ${{ host }}`));

  switch (step.kind) {
    case "install":
    case "terminalInstall": {
      if (done) {
        return StepTitle(h, true).children(
          provider.version
            ? m(msg`Installed · ${{ version: provider.version }}`)
            : m(msg({ context: "agent setup step" })`Installed`),
        );
      }
      const title = StepTitle(h, false).children(m(msg`Install ${{ agent: name }}`));
      if (!current) return title;
      if (step.kind === "terminalInstall") {
        return [
          title,
          StepText(h).children(
            m(msg("This server cannot install it for you. Install it in a terminal here.")),
          ),
          StepActions(h).children(
            Button(h, {
              variant: "default",
              size: "compact",
              disabled: !options.terminalAvailable,
              onPress: WelcomeAgentsMessage.PressedRunTerminal({ instanceId }),
            }).children(m(msg("Open terminal"))),
          ),
        ];
      }
      const install = options.install;
      const running = isInstallRunning(install);
      const preparing = model.preparing.includes(instanceId);
      const startError = model.installErrors[instanceId] ?? null;
      const failed = startError !== null || install?.phase === "failed";
      const command = installCommandFor(provider, options.environment?.os ?? "unknown");
      const note = vendorInstallerNote(provider, install);
      const installerNote = note === null ? null : m(note);
      const showCommand = model.showCommand.includes(instanceId);
      return [
        title,
        running && install?.totalBytes
          ? h.div.class("mt-2 h-0.5 w-48 max-w-full rounded-full bg-border").children(
              h.div.class("h-0.5 rounded-full bg-foreground").style({
                width: `${Math.min(100, Math.round((install.downloadedBytes / install.totalBytes) * 100))}%`,
              }),
            )
          : null,
        failed
          ? StepAlert(h).children(startError ?? install?.message ?? m(msg("Could not install.")))
          : running
            ? StepText(h).children(InstallProgressText(m, install))
            : preparing
              ? StepText(h).children(m(msg("Starting the official installer…")))
              : null,
        installerNote === null
          ? null
          : StepText(h).attr("dir", textDirection(installerNote)).children(installerNote),
        StepActions(h).children(
          !running && !preparing
            ? Button(h, {
                variant: "default",
                size: "compact",
                disabled: !options.canSetUp,
                onPress: WelcomeAgentsMessage.PressedRetryInstall({ instanceId }),
              }).children(
                failed
                  ? m(msg("Retry"))
                  : m(msg({ context: "verb, installs an agent CLI" })`Install`),
              )
            : null,
          command === null
            ? null
            : InlineButton(h, {
                tone: "muted",
                onPress: WelcomeAgentsMessage.ToggledShowCommand({ instanceId }),
              }).children(showCommand ? m(msg("Hide command")) : m(msg("Show command"))),
        ),
        showCommand && command !== null ? CommandBlock(h, m, command) : null,
      ];
    }
    case "terminalSignIn": {
      const title = StepTitle(h, done).children(m(msg`Sign in to ${{ agent: name }}`));
      if (!current) return title;
      return [
        title,
        StepText(h).children(
          m(msg("Sign in from a terminal here. This page updates when you are done.")),
        ),
        StepActions(h).children(
          Button(h, {
            variant: "default",
            size: "compact",
            disabled: !options.terminalAvailable,
            onPress: WelcomeAgentsMessage.PressedRunTerminal({ instanceId }),
          }).children(m(msg("Open terminal"))),
        ),
      ];
    }
    case "signIn": {
      const title = StepTitle(h, done).children(m(msg`Sign in to ${{ agent: name }}`));
      if (!current) return title;
      const loadError = auth === null ? (model.authLoadErrors[instanceId] ?? null) : null;
      if (loadError !== null) {
        return [
          title,
          StepAlert(h).children(loadError),
          StepActions(h).children(
            Button(h, {
              variant: "default",
              size: "compact",
              onPress: WelcomeAgentsMessage.PressedRetryAuthState({ instanceId }),
            }).children(m(msg("Retry"))),
            otherWays,
          ),
        ];
      }
      const startError = model.signInErrors[instanceId] ?? null;
      const starting = model.startingSignIn.includes(instanceId);
      const failed = startError !== null || step.status === "failed";
      // An idle sign-in is about to start by itself; only a failed or cancelled one needs a click.
      const canRestart = !starting && (failed || step.status === "stopped");
      return [
        title,
        failed
          ? StepAlert(h).children(startError ?? step.message ?? m(msg("Could not sign in.")))
          : StepText(h).children(
              step.message ??
                (step.status === "verifying"
                  ? m(msg("Checking your sign-in…"))
                  : step.status === "stopped" && !starting
                    ? m(msg("Sign-in stopped."))
                    : m(msg("Getting the sign-in page ready…"))),
            ),
        StepActions(h).children(
          canRestart
            ? Button(h, {
                variant: "default",
                size: "compact",
                disabled,
                onPress: WelcomeAgentsMessage.PressedStartAgain({ instanceId }),
              }).children(m(msg("Start again")))
            : null,
          otherWays,
        ),
      ];
    }
    case "openPage": {
      const host = step.host ?? m(msg("the sign-in page"));
      // A copied link moves on to the code, but only the user can open it.
      if (done && unopenedUrl !== null) {
        return [
          StepTitle(h, true).children(m(msg`Sign in at ${{ host }}`)),
          StepText(h).children(unopenedMessage),
          StepActions(h).children(copyLink),
        ];
      }
      if (done) {
        return StepTitle(h, true).children(
          m(msg`${{ host }} opened`),
          " ",
          h.span.class("text-muted-foreground").children(
            "· ",
            InlineButton(h, {
              tone: "muted",
              onPress: WelcomeAgentsMessage.PressedOpenPage({ instanceId, url: step.url }),
            }).children(m(msg("Open again"))),
          ),
        );
      }
      const title = StepTitle(h, false).children(m(msg`Sign in at ${{ host }}`));
      if (!current) return title;
      return [
        title,
        StepText(h).children(
          marks.opened
            ? m(msg`Finish signing in at ${{ host }}. This page updates when you are done.`)
            : m(
                msg`This opens ${{ host }} in a new tab. Sign in with your account, then come back here.`,
              ),
        ),
        StepActions(h).children(openButton(step.url, host), copyLink, otherWays),
        errorLine,
      ];
    }
    case "pasteCode": {
      const host = step.host ?? m(msg("the sign-in page"));
      // Codex's browser sign-in ends on a localhost page, which a remote machine can't serve.
      const redirect = provider.driver === "codex" && step.via.type === "complete";
      const title = StepTitle(h, done).children(
        redirect ? m(msg("Paste the URL from the sign-in tab")) : m(msg("Paste the code")),
      );
      if (!current || auth?.flowId == null) return title;
      const via = step.via;
      return [
        title,
        StepText(h).children(
          redirect
            ? m(msg("If the final localhost page does not load, paste its full URL here."))
            : m(msg`${{ host }} shows a code when you finish. Paste it here.`),
        ),
        via.type === "respond" && via.fields.length !== 1
          ? CredentialsForm(h, m, { instanceId, fields: via.fields, model, disabled })
          : CodeForm(h, m, {
              instanceId,
              placeholder: redirect
                ? m(msg("Paste the URL from the sign-in tab"))
                : m(msg`Code from ${{ host }}`),
              value: model.codes[instanceId] ?? "",
              disabled: disabled || auth.phase === "verifying",
            }),
        StepActions(h).children(otherWays),
        errorLine,
      ];
    }
    case "copyCode": {
      if (done) {
        return StepTitle(h, true).children(
          m(msg("Your code")),
          " ",
          h.code.class("font-mono text-foreground select-all").children(step.code),
        );
      }
      const title = StepTitle(h, false).children(m(msg("Copy your code")));
      if (!current) return title;
      return [
        title,
        h.code
          .class("mt-1 block font-mono text-2xl tracking-widest text-foreground select-all")
          .children(step.code),
        errorLine,
        StepActions(h).children(
          Button(h, {
            variant: "default",
            size: "compact",
            onPress: WelcomeAgentsMessage.PressedCopyText({
              instanceId,
              text: step.code,
              mark: "copied",
            }),
          }).children(
            copied ? Icons.check(h, 12) : LucideIcon(h, Copy, { size: 12 }),
            m(msg("Copy code")),
          ),
          otherWays,
        ),
      ];
    }
    case "enterCode": {
      const host = step.host ?? m(msg("the sign-in page"));
      const title = StepTitle(h, done).children(m(msg`Enter it at ${{ host }}`));
      if (!current) return title;
      return [
        title,
        StepText(h).children(
          marks.opened
            ? m(msg`Finish at ${{ host }}. This page updates when you are done.`)
            : m(msg`This opens ${{ host }} in a new tab. Paste your code there.`),
        ),
        // The one place the Welcome page names ChatGPT: Codex's device code needs this setting.
        provider.driver === "codex"
          ? h.p
              .class("mt-1 text-xs text-muted-foreground")
              .children(
                m(msg("First time? Turn on device code sign-in in ChatGPT security settings.")),
              )
          : null,
        StepActions(h).children(openButton(step.url, host), copyLink, otherWays),
        errorLine,
      ];
    }
    case "credentials": {
      const title = StepTitle(h, done).children(m(msg`Sign in to ${{ agent: name }}`));
      if (!current || auth?.flowId == null) return title;
      return [
        title,
        CredentialsForm(h, m, { instanceId, fields: step.fields, model, disabled }),
        StepActions(h).children(otherWays),
        errorLine,
      ];
    }
    case "plaintextStorage": {
      const title = StepTitle(h, done).children(m(msg("Save your sign-in")));
      if (!current || auth?.flowId == null) return title;
      const question = m(
        plaintextStorageQuestion(name, options.environment?.label ?? m(msg("this computer"))),
      );
      return [
        title,
        StepText(h).attr("dir", textDirection(question)).children(question),
        StepActions(h).children(
          PlaintextStorageChoice(h, m, "xs", disabled, (allow) =>
            WelcomeAgentsMessage.ChosePlaintextStorage({ instanceId, allow }),
          ),
        ),
        errorLine,
      ];
    }
  }
};

/** apps/web's CommandBlock: the command after a prompt, with a copy button. */
const CommandBlock = (h: H, m: M, command: string) =>
  h.div
    .class(
      "mt-2 flex items-center justify-between gap-3 rounded-lg border border-border bg-muted/50 px-3 py-2.5 font-mono text-sm",
    )
    .children(
      h.span
        .class("min-w-0 truncate")
        .children(h.span.class("mr-2 text-muted-foreground").children("$"), command),
      CopyButton(h, {
        key: `copy:${command}`,
        text: command,
        label: m(msg("Copy command")),
        variant: "ghost",
        size: "icon-xs",
        iconOnly: true,
      }),
    );

/** A pasted sign-in code. Sends the value and nothing else; it is never logged. */
const CodeForm = (
  h: H,
  m: M,
  options: {
    readonly instanceId: ProviderInstanceId;
    readonly placeholder: string;
    readonly value: string;
    readonly disabled: boolean;
  },
) =>
  h.form
    .class("mt-2 flex max-w-md gap-2")
    .on("submit", () => WelcomeAgentsMessage.SubmittedCode({ instanceId: options.instanceId }))
    .children(
      Input(h, {
        value: options.value,
        size: "sm",
        disabled: options.disabled,
        onUpdate: (value) =>
          WelcomeAgentsMessage.ChangedCode({
            instanceId: options.instanceId,
            value: Redacted.make(value),
          }),
      })
        .attr("type", "password")
        .attr("autocomplete", "off")
        .attr("aria-label", options.placeholder)
        .attr("placeholder", options.placeholder)
        .attr("maxlength", "16384"),
      Button(h, {
        type: "submit",
        variant: "default",
        size: "sm",
        disabled: options.disabled || options.value.trim() === "",
      }).children(m(msg("Finish"))),
    );

/** apps/web's ProviderAuthCredentialsForm, such as an API key, finished with Finish. */
const CredentialsForm = (
  h: H,
  m: M,
  options: {
    readonly instanceId: ProviderInstanceId;
    readonly fields: ReadonlyArray<{
      readonly name: string;
      readonly label: string;
      readonly secret: boolean;
    }>;
    readonly model: WelcomeAgentsModel;
    readonly disabled: boolean;
  },
) => {
  const values = options.model.credentials[options.instanceId] ?? {};
  return h.form
    .class("grid gap-2 py-2 text-sm leading-normal")
    .on("submit", () =>
      WelcomeAgentsMessage.SubmittedCredentials({ instanceId: options.instanceId }),
    )
    .children(
      options.fields.map((field) =>
        h.label
          .key(field.name)
          .class("grid gap-1")
          .children(
            field.label,
            Input(h, {
              value: values[field.name] ?? "",
              size: "sm",
              disabled: options.disabled,
              onUpdate: (value) =>
                WelcomeAgentsMessage.ChangedCredential({
                  instanceId: options.instanceId,
                  name: field.name,
                  value: Redacted.make(value),
                }),
            })
              .attr("type", field.secret ? "password" : "text")
              .attr("autocomplete", "off")
              .attr("maxlength", "16384"),
          ),
      ),
      Button(h, {
        type: "submit",
        variant: "outline",
        size: "sm",
        disabled: options.disabled,
      })
        .class("w-fit")
        .children(m(msg("Finish"))),
    );
};

/**
 * apps/web's OtherWaysToSignIn: the server's other methods, such as an API key, and a terminal.
 * Picking a method restarts the sign-in with it.
 */
const OtherWaysToSignIn = (
  h: H,
  m: M,
  options: {
    readonly provider: ServerProvider;
    readonly model: WelcomeAgentsModel;
    readonly auth: ProviderAuthState | null;
    readonly disabled: boolean;
    readonly terminalAvailable: boolean;
  },
) => {
  const instanceId = options.provider.instanceId;
  const methods = options.auth?.methods ?? [];
  const active = options.model.methods[instanceId] ?? methods[0]?.id ?? null;
  const others = methods.filter((method) => method.id !== active);
  if (others.length === 0 && !options.terminalAvailable) return null;
  if (!options.model.otherWaysOpen.includes(instanceId)) {
    return InlineButton(h, {
      tone: "muted",
      onPress: WelcomeAgentsMessage.ToggledOtherWays({ instanceId }),
    })
      .attr("aria-expanded", "false")
      .children(m(msg("Other ways to sign in")));
  }
  return h.span.class("flex basis-full flex-wrap items-center gap-2").children(
    others.map((method) =>
      Button(h, {
        variant: "outline",
        size: "compact",
        disabled: options.disabled,
        onPress: WelcomeAgentsMessage.PickedSignInMethod({ instanceId, methodId: method.id }),
      })
        .key(method.id)
        .children(method.name),
    ),
    options.terminalAvailable
      ? Button(h, {
          variant: "outline",
          size: "compact",
          disabled: options.disabled,
          onPress: WelcomeAgentsMessage.PressedUseTerminal({ instanceId }),
        }).children(m(msg("Use a terminal")))
      : null,
  );
};
