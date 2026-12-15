import { mSource, msg } from "gt-react-native";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  configuredSecretSources,
  secretRequestReference,
  type SecretRequestSource,
} from "@t3tools/client-runtime/secret-request";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import {
  isManagedSettingPath,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
  type ManagedPolicySummary,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  type ProviderInstanceMutation,
  type SecretProviderId,
  type ServerConfig,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import type { MessageResolver } from "../../../i18n/messages";

// An agent's environment variables as the web's provider settings edit them
// (ProviderInstanceCard's ProviderEnvironmentSection): its API keys and other CLI settings.

type Environment = ReadonlyArray<ProviderInstanceEnvironmentVariable>;
const isVariableName = Schema.is(ProviderInstanceEnvironmentVariableName);

export interface KeyAgent {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly name: string;
  /** What settings hold for it; a default slot nobody configured has none until its first write. */
  readonly instance: ProviderInstanceConfig | undefined;
  readonly variableCount: number;
}

interface AgentsInput {
  readonly providerInstances: ServerSettings["providerInstances"];
  readonly providers: ReadonlyArray<ServerProvider>;
}

function toAgent(
  instanceId: ProviderInstanceId,
  instance: ProviderInstanceConfig | undefined,
  provider: ServerProvider | undefined,
): KeyAgent | undefined {
  const driver = instance?.driver ?? provider?.driver;
  if (driver === undefined) return undefined;
  return {
    instanceId,
    driver,
    name:
      instance?.displayName?.trim() ||
      provider?.displayName?.trim() ||
      providerClients.get(driver)?.label ||
      String(driver),
    instance,
    variableCount: instance?.environment?.length ?? 0,
  };
}

const configured = (input: AgentsInput, instanceId: string) =>
  Object.hasOwn(input.providerInstances, instanceId)
    ? input.providerInstances[instanceId as ProviderInstanceId]
    : undefined;

/** The agents the server reports, in its order, then any configured ones it has not reported. */
export function keyAgents(input: AgentsInput): KeyAgent[] {
  const reported = new Set<string>(input.providers.map((provider) => provider.instanceId));
  const live = input.providers.flatMap((provider) => {
    const agent = toAgent(provider.instanceId, configured(input, provider.instanceId), provider);
    return agent ? [agent] : [];
  });
  const unreported = Object.keys(input.providerInstances).flatMap((instanceId) => {
    if (reported.has(instanceId)) return [];
    const agent = toAgent(
      ProviderInstanceId.make(instanceId),
      configured(input, instanceId),
      undefined,
    );
    return agent ? [agent] : [];
  });
  return [...live, ...unreported];
}

export function keyAgent(
  input: AgentsInput & { readonly instanceId: ProviderInstanceId },
): KeyAgent | undefined {
  return toAgent(
    input.instanceId,
    configured(input, input.instanceId),
    input.providers.find((provider) => provider.instanceId === input.instanceId),
  );
}

export interface KeyLocks {
  readonly names: ReadonlySet<string>;
  /** The policy pins the whole environment: nothing can be added, changed or removed. */
  readonly whole: boolean;
  readonly reason: string;
}

/**
 * The variables an administrator's policy pins for this agent, as the web reads them per driver;
 * a lock on the agent's settings, or on every agent's, pins them all, as the agents list reads it.
 */
export function managedKeyLocks(
  policy: ManagedPolicySummary | undefined,
  agent: Pick<KeyAgent, "driver" | "instanceId">,
  resolve: MessageResolver = mSource,
): KeyLocks | undefined {
  if (policy === undefined) return undefined;
  const pinned = isManagedSettingPath(policy, `providerInstances.${agent.instanceId}`);
  const paths = policy.limits?.providers?.lockedInstanceFields?.[agent.driver] ?? [];
  if (!pinned && paths.length === 0) return undefined;
  return {
    names: new Set(
      paths.flatMap((path) =>
        path.startsWith("environment.") ? [path.slice("environment.".length)] : [],
      ),
    ),
    whole: pinned || paths.includes("environment"),
    reason: resolve(msg`Managed by ${{ organization: policy.organization }}.`),
  };
}

export type KeyValue =
  /** A literal kept in the server's secret store; clients learn only whether one is stored. */
  | { readonly type: "secret"; readonly stored: boolean }
  | { readonly type: "plain"; readonly value: string }
  | { readonly type: "reference"; readonly provider: SecretProviderId; readonly reference: string };

export interface KeyRow {
  readonly name: string;
  readonly value: KeyValue;
  readonly managed: boolean;
}

function keyValue(variable: ProviderInstanceEnvironmentVariable): KeyValue {
  if (typeof variable.value !== "string") {
    return {
      type: "reference",
      provider: variable.value.provider,
      reference: variable.value.reference,
    };
  }
  if (variable.sensitive) return { type: "secret", stored: variable.valueRedacted === true };
  return { type: "plain", value: variable.value };
}

export function keyRows(environment: Environment, locks: KeyLocks | undefined): KeyRow[] {
  return environment.map((variable) => ({
    name: variable.name,
    value: keyValue(variable),
    managed: locks !== undefined && (locks.whole || locks.names.has(variable.name)),
  }));
}

/** One line on what a variable holds; a secret's value is never part of it. */
export function keyRowSummary(
  row: KeyRow,
  secretProviders: Readonly<Record<string, { readonly label: string } | undefined>>,
  resolve: MessageResolver = mSource,
): string {
  const value = row.value;
  if (value.type === "secret") {
    return value.stored
      ? resolve(msg("Secret, stored on the server"))
      : resolve(msg("Secret, not set"));
  }
  if (value.type === "plain") return value.value === "" ? resolve(msg("Empty")) : value.value;
  const provider = Object.hasOwn(secretProviders, value.provider)
    ? secretProviders[value.provider]?.label
    : undefined;
  return `${provider ?? value.provider} · ${value.reference}`;
}

/**
 * The secret providers a variable may read from: none where the server has them turned off or
 * would drop a reference, as the web's source picker offers them (SecretSourceInput.tsx).
 */
export function keySources(
  config: Pick<ServerConfig, "featureFlags" | "secretReferences" | "settings">,
  resolve: MessageResolver = mSource,
): ReadonlyArray<SecretRequestSource> {
  return hasFeatureFlag(config, "secretProviders") && config.secretReferences === true
    ? configuredSecretSources(config.settings.secretProviders, resolve)
    : [];
}

/**
 * Where a variable's value comes from: typed as a secret, plain text, or a secret provider. The
 * first two can't be a provider's id, whose slug starts with a letter or digit (the web's "__stored__").
 */
export const SECRET_SOURCE = "__secret__";
export const PLAIN_SOURCE = "__plain__";
export type KeySource = typeof SECRET_SOURCE | typeof PLAIN_SOURCE | SecretProviderId;

export interface KeyDraft {
  readonly name: string;
  readonly source: KeySource;
  /** A secret, plain text, or a reference in the source's syntax, as typed. */
  readonly value: string;
}

export function keyDraft(
  row: KeyRow | undefined,
  suggestion?: { readonly name: string; readonly sensitive: boolean },
): KeyDraft {
  if (row === undefined) {
    return {
      name: suggestion?.name ?? "",
      source: suggestion?.sensitive === false ? PLAIN_SOURCE : SECRET_SOURCE,
      value: "",
    };
  }
  const value = row.value;
  if (value.type === "secret") return { name: row.name, source: SECRET_SOURCE, value: "" };
  if (value.type === "plain") return { name: row.name, source: PLAIN_SOURCE, value: value.value };
  return { name: row.name, source: value.provider, value: value.reference };
}

export interface KeyDraftIssues {
  readonly name?: string;
  readonly value?: string;
}

export type KeyPlan =
  | { readonly kind: "ok"; readonly environment: Environment }
  | { readonly kind: "invalid"; readonly issues: KeyDraftIssues };

function nameIssue(
  name: string,
  others: Environment,
  locks: KeyLocks | undefined,
  resolve: MessageResolver,
): string | undefined {
  if (name.length === 0) return resolve(msg("Enter a name."));
  if (!isVariableName(name)) {
    return resolve(
      msg("Use letters, digits and underscores, up to 128, not starting with a digit."),
    );
  }
  if (locks !== undefined && (locks.whole || locks.names.has(name))) return locks.reason;
  if (others.some((variable) => variable.name === name)) {
    return resolve(msg("This agent already has a variable with this name."));
  }
  return undefined;
}

type ValueResult =
  | { readonly variable: ProviderInstanceEnvironmentVariable }
  | { readonly issue: string };

function planValue(
  name: string,
  draft: KeyDraft,
  previous: ProviderInstanceEnvironmentVariable | undefined,
  sources: ReadonlyArray<SecretRequestSource>,
  resolve: MessageResolver,
): ValueResult {
  const stored =
    previous !== undefined &&
    previous.sensitive &&
    typeof previous.value === "string" &&
    previous.valueRedacted === true;
  if (draft.source === PLAIN_SOURCE) {
    if (stored && draft.value === "") {
      return {
        issue: resolve(msg("Enter a value. Saving it as plain text replaces the stored secret.")),
      };
    }
    return { variable: { name, value: draft.value, sensitive: false } };
  }
  const typed = draft.value.trim();
  if (draft.source === SECRET_SOURCE) {
    if (typed.length > 0) return { variable: { name, value: typed, sensitive: true } };
    // The server keeps a stored secret under its variable's name, so only the same name keeps it.
    if (stored && previous.name === name) {
      return { variable: { name, value: "", sensitive: true, valueRedacted: true } };
    }
    return {
      issue: stored
        ? resolve(msg("Enter the value again to rename a stored secret."))
        : resolve(msg("Enter the secret value.")),
    };
  }
  const unchanged =
    previous !== undefined &&
    typeof previous.value !== "string" &&
    previous.value.provider === draft.source &&
    previous.value.reference === typed;
  if (unchanged) return { variable: { ...previous, name } };
  const source = sources.find((candidate) => candidate.id === draft.source);
  if (source === undefined) {
    return { issue: resolve(msg("This secret provider is not available on this server.")) };
  }
  if (typed.length === 0) {
    return {
      issue: resolve(msg`Enter a reference, such as ${{ example: source.referencePlaceholder }}.`),
    };
  }
  const reference = secretRequestReference(source, typed);
  if (reference === undefined) return { issue: source.invalidReferenceMessage };
  return { variable: { name, value: reference, sensitive: true } };
}

/**
 * The agent's environment with the draft saved over the variable named `original` (or added when
 * it is null), or every field that blocks it, one message each. Other variables go back as the
 * server sent them, so stored secrets among them stay stored.
 */
export function planKeySave(input: {
  readonly environment: Environment;
  readonly original: string | null;
  readonly draft: KeyDraft;
  readonly sources: ReadonlyArray<SecretRequestSource>;
  readonly locks: KeyLocks | undefined;
  readonly resolve?: MessageResolver;
}): KeyPlan {
  const resolve = input.resolve ?? mSource;
  const index =
    input.original === null
      ? -1
      : input.environment.findIndex((variable) => variable.name === input.original);
  const previous = index === -1 ? undefined : input.environment[index];
  const others = input.environment.filter((_, position) => position !== index);
  const name = input.draft.name.trim();
  const nameProblem = nameIssue(name, others, input.locks, resolve);
  const value = planValue(name, input.draft, previous, input.sources, resolve);
  if (nameProblem !== undefined || "issue" in value) {
    return {
      kind: "invalid",
      issues: {
        ...(nameProblem === undefined ? {} : { name: nameProblem }),
        ...("issue" in value ? { value: value.issue } : {}),
      },
    };
  }
  return {
    kind: "ok",
    environment:
      index === -1
        ? [...input.environment, value.variable]
        : input.environment.map((variable, position) =>
            position === index ? value.variable : variable,
          ),
  };
}

export function planKeyRemoval(environment: Environment, name: string): Environment {
  return environment.filter((variable) => variable.name !== name);
}

/** The settings write that gives the agent `environment`, with the rest of its config unchanged. */
export function keyInstanceMutation(
  agent: KeyAgent,
  environment: Environment,
): ProviderInstanceMutation {
  const { environment: _previous, ...rest } = agent.instance ?? { driver: agent.driver };
  return {
    operation: "upsert",
    instanceId: agent.instanceId,
    instance: environment.length > 0 ? { ...rest, environment } : rest,
  };
}

/** The driver's own variables (an API key it reads, say) that the agent does not set yet. */
export function keySuggestions(
  driver: ProviderDriverKind,
  environment: Environment,
): ReadonlyArray<{ readonly name: string; readonly label: string; readonly sensitive: boolean }> {
  const fields = providerClients.get(driver)?.environmentFields ?? [];
  return fields.flatMap((field) =>
    environment.some((variable) => variable.name === field.name)
      ? []
      : [{ name: field.name, label: field.label, sensitive: field.sensitive !== false }],
  );
}
