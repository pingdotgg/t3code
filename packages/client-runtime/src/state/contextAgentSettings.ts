import { CONTEXT_AGENT_SETTINGS_WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createContextAgentSettingsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    // The accounts of a context-agent instance's app while its settings are open.
    accounts: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:context-agent:accounts",
      tag: CONTEXT_AGENT_SETTINGS_WS_METHODS.subscribeAccounts,
      idleTtlMs: 0,
    }),
    // One change to the app's accounts, a model test, or a look at an endpoint's models.
    accountCommand: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:context-agent:account-command",
      tag: CONTEXT_AGENT_SETTINGS_WS_METHODS.accountCommand,
    }),
    // The app's own settings while its settings page is open.
    appSettings: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:context-agent:app-settings",
      tag: CONTEXT_AGENT_SETTINGS_WS_METHODS.subscribeAppSettings,
      idleTtlMs: 0,
    }),
    // One change to the app's own settings.
    appSettingsCommand: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:context-agent:app-settings-command",
      tag: CONTEXT_AGENT_SETTINGS_WS_METHODS.appSettingsCommand,
    }),
  };
}
