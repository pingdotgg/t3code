import {
  builtInSourceControlDefinitions,
  builtInSourceControlOrder,
} from "@t3tools/source-control-definitions/registry";
import {
  fromClientSourceControlDefinition,
  HostCredentialSettings,
  makeSourceControlDefinitionRegistry,
  readSourceControlHostSettings,
  type SourceControlAppSignIn,
  type SourceControlChangeRequestUrlPattern,
  type SourceControlClientDefinition,
  type SourceControlDefinition,
  type SourceControlDefinitionRegistry,
} from "@t3tools/source-control-core/shared/definition";
import type {
  ServerSettings,
  SourceControlAppAccessInput,
  SourceControlProviderDiscoveryItem,
} from "@t3tools/contracts";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mFallback, msg, type M } from "gt-i18n";

import { sourceControlInstallHintText } from "./contractLabels.ts";
import { sameData } from "./state/sameData.ts";

export {
  isMonochromeSourceControlIcon,
  isSafeHttpUrl,
  UNKNOWN_SOURCE_CONTROL_CLIENT,
  type ChangeRequestLink,
  type ChangeRequestTerminology,
  type HostAccountChoice,
  type HostCredentialSettings,
  type ParsedChangeRequestUrl,
  type ReferenceAutolink,
  type SourceControlAppSignIn,
  type SourceControlChangeRequestUrlPattern,
  type SourceControlClientDefinition,
  type SourceControlCliSignIn,
  type SourceControlDefinition,
  type SourceControlHostCredentials,
  type SourceControlIcon,
} from "@t3tools/source-control-core/shared/definition";

let clientRegistry: SourceControlDefinitionRegistry = builtInSourceControlDefinitions;
let clientRevision = 0;
const pluginsByEnvironment = new Map<string, ReadonlyArray<SourceControlClientDefinition>>();
const environmentRegistries = new Map<string, SourceControlDefinitionRegistry>();
const listeners = new Set<() => void>();

function makeRegistryWithInstalled(
  installed: ReadonlyArray<SourceControlDefinition>,
): SourceControlDefinitionRegistry {
  if (installed.length === 0) return builtInSourceControlDefinitions;
  const installedKinds = installed.map(({ kind }) => kind);
  return makeSourceControlDefinitionRegistry(
    [...builtInSourceControlDefinitions.definitions, ...installed],
    {
      claimChangeRequestUrlsFirst: [
        ...installedKinds,
        ...builtInSourceControlOrder.claimChangeRequestUrlsFirst,
      ],
      recognizeRemotesIn: [...installedKinds, ...builtInSourceControlOrder.recognizeRemotesIn],
    },
  );
}

function resolvePatternDefaultRepositoryHost(
  definition: SourceControlClientDefinition,
): ReadonlyArray<SourceControlChangeRequestUrlPattern> {
  const defaultHost = definition.publicHost?.trim() || null;
  return (definition.changeRequestUrlPatterns ?? []).map((pattern) =>
    pattern.repositoryHost === undefined && defaultHost !== null
      ? { ...pattern, repositoryHost: defaultHost }
      : pattern,
  );
}

function mergeGlobalPluginEntry(
  existing: {
    readonly data: SourceControlClientDefinition;
    readonly publicHosts: ReadonlyArray<string>;
  },
  incoming: SourceControlClientDefinition,
): {
  readonly data: SourceControlClientDefinition;
  readonly publicHosts: ReadonlyArray<string>;
} {
  const incomingHost = incoming.publicHost?.trim().toLowerCase() || null;
  const publicHosts =
    incomingHost !== null && !existing.publicHosts.includes(incomingHost)
      ? [...existing.publicHosts, incomingHost]
      : existing.publicHosts;
  if (sameData(existing.data, incoming)) {
    return { data: existing.data, publicHosts };
  }
  const patterns = [
    ...resolvePatternDefaultRepositoryHost(existing.data),
    ...resolvePatternDefaultRepositoryHost(incoming),
  ];
  const uniquePatterns = patterns.filter(
    (pattern, index) => patterns.findIndex((other) => sameData(other, pattern)) === index,
  );
  const sharedPublicHost =
    existing.data.publicHost?.trim().toLowerCase() === incomingHost
      ? existing.data.publicHost
      : null;
  return {
    data: {
      ...existing.data,
      publicHost: sharedPublicHost,
      ...(uniquePatterns.length > 0 ? { changeRequestUrlPatterns: uniquePatterns } : {}),
    },
    publicHosts,
  };
}

function hydrateMergedPluginDefinition(entry: {
  readonly data: SourceControlClientDefinition;
  readonly publicHosts: ReadonlyArray<string>;
}): SourceControlDefinition {
  const definition = fromClientSourceControlDefinition(entry.data);
  if (entry.publicHosts.length <= 1) return definition;
  return {
    ...definition,
    recognizeRemote: (remote) => {
      for (const host of entry.publicHosts) {
        if (remote.hostname === host || remote.host === host) {
          return { kind: definition.kind, name: definition.label, baseUrl: `https://${host}` };
        }
      }
      return null;
    },
  };
}

function rebuildClientRegistry() {
  environmentRegistries.clear();
  const mergedByKind = new Map<
    string,
    { readonly data: SourceControlClientDefinition; readonly publicHosts: ReadonlyArray<string> }
  >();
  for (const [environmentId, definitions] of pluginsByEnvironment.entries()) {
    const envInstalled: Array<SourceControlDefinition> = [];
    const envSeen = new Set<string>();
    for (const data of definitions) {
      if (!envSeen.has(data.kind)) {
        envSeen.add(data.kind);
        envInstalled.push(fromClientSourceControlDefinition(data));
      }
      const existing = mergedByKind.get(data.kind);
      if (existing === undefined) {
        const host = data.publicHost?.trim().toLowerCase() || null;
        mergedByKind.set(data.kind, { data, publicHosts: host === null ? [] : [host] });
      } else {
        mergedByKind.set(data.kind, mergeGlobalPluginEntry(existing, data));
      }
    }
    if (envInstalled.length > 0) {
      environmentRegistries.set(environmentId, makeRegistryWithInstalled(envInstalled));
    }
  }
  const installed = [...mergedByKind.values()].map(hydrateMergedPluginDefinition);
  clientRegistry = makeRegistryWithInstalled(installed);
  clientRevision += 1;
  for (const listener of listeners) {
    listener();
  }
}

/**
 * Bundled hosts plus pure-data plugin definitions received from connected servers. Read on use
 * rather than capturing at import time so dynamically loaded server plugins appear live.
 */
export const sourceControlClients: SourceControlDefinitionRegistry = new Proxy(
  builtInSourceControlDefinitions,
  {
    get: (_, key) => Reflect.get(clientRegistry, key),
  },
);

/**
 * Resolves the source control registry for `environmentId` (bundled hosts plus that environment's
 * own installed plugins), falling back to the global registry when `environmentId` is absent or
 * reports no plugins.
 */
export function sourceControlClientsForEnvironment(
  environmentId?: string | null,
): SourceControlDefinitionRegistry {
  if (!environmentId) return sourceControlClients;
  return environmentRegistries.get(environmentId) ?? sourceControlClients;
}

export function subscribeSourceControlClients(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSourceControlClientsRevision(): number {
  return clientRevision;
}

/**
 * Registers or updates the installed plugin definitions reported by `environmentId`.
 * Built-in kinds and `"unknown"` are ignored so plugins cannot shadow bundled hosts.
 */
export function syncEnvironmentSourceControlPlugins(
  environmentId: string,
  plugins: ReadonlyArray<SourceControlClientDefinition> | undefined,
): void {
  const valid = (plugins ?? []).filter(
    (plugin) =>
      plugin.kind !== "unknown" && builtInSourceControlDefinitions.find(plugin.kind) === undefined,
  );
  if (valid.length === 0) {
    if (!pluginsByEnvironment.has(environmentId)) return;
    pluginsByEnvironment.delete(environmentId);
    rebuildClientRegistry();
    return;
  }
  const previous = pluginsByEnvironment.get(environmentId);
  if (previous !== undefined && sameData(previous, valid)) return;
  pluginsByEnvironment.set(environmentId, valid);
  rebuildClientRegistry();
}

export function removeEnvironmentSourceControlPlugins(environmentId: string): void {
  if (!pluginsByEnvironment.delete(environmentId)) return;
  rebuildClientRegistry();
}

/** The saved per-hostname accounts and tokens of a host whose definition has `credentials`. */
export function readHostCredentialSettings(
  settings: Pick<ServerSettings, "sourceControlHosts">,
  kind: string,
): HostCredentialSettings {
  return readSourceControlHostSettings(HostCredentialSettings, settings.sourceControlHosts[kind]);
}

/** A host's change request term where it opens a sentence: "Merge request merged". */
export function capitalizeTerm(term: string): string {
  return term.charAt(0).toUpperCase() + term.slice(1);
}

/** The repository a remote names, when its host has an app sign-in that could reach it. */
export function appSignInTargetForRemote(remoteUrl: string): {
  readonly definition: SourceControlDefinition;
  readonly appSignIn: SourceControlAppSignIn;
  readonly input: SourceControlAppAccessInput;
} | null {
  const parsed = parseGitRemoteRepository(remoteUrl);
  const provider = sourceControlClients.recognizeRemote(remoteUrl);
  const definition = provider ? sourceControlClients.find(provider.kind) : undefined;
  const appSignIn = definition?.credentials?.appSignIn;
  if (parsed === null || definition === undefined || appSignIn === undefined) return null;
  if (!appSignIn.hosts.includes(parsed.host)) return null;
  // The parser lowercases; keep the remote's own casing for display when it names the same path.
  const asWritten = remoteUrl
    .trim()
    .replace(/\.git\/?$/i, "")
    .split(/[/:]/)
    .slice(-2)
    .join("/");
  const repository = asWritten.toLowerCase() === parsed.path ? asWritten : parsed.path;
  return {
    definition,
    appSignIn,
    input: { provider: definition.kind, host: parsed.host, repository },
  };
}

export const sourceControlProviderReady = (item: SourceControlProviderDiscoveryItem) =>
  item.status === "available" && item.auth.status === "authenticated";

/** The line under a provider's name: whether it works on this server, and what to do if not. */
export function sourceControlProviderSummary(
  item: SourceControlProviderDiscoveryItem,
  resolve: M = mFallback,
): string {
  const installHint = sourceControlInstallHintText(item.installHint, resolve);
  if (item.status !== "available")
    return resolve(msg`Not available on this server: ${{ hint: installHint }}`);
  const { auth } = item;
  const detail = Option.getOrNull(auth.detail);
  if (auth.status === "authenticated") {
    const account = Option.getOrNull(auth.account);
    if (account && detail) return resolve(msg`Authenticated as ${{ account }} · ${{ detail }}`);
    if (account) return resolve(msg`Authenticated as ${{ account }}`);
    if (detail) return resolve(msg`Authenticated · ${{ detail }}`);
    return resolve(msg("Authenticated"));
  }
  if (auth.status === "unauthenticated") {
    if (auth.accounts?.some((entry) => entry.authenticated))
      return detail ?? resolve(msg`Every ${{ provider: item.label }} host is turned off.`);
    const cliSignIn = sourceControlClients.find(item.kind)?.cliSignIn;
    if (cliSignIn !== undefined) {
      return resolve(
        msg`Run ${{ command: cliSignIn.command }} on the selected server, then rescan.`,
      );
    }
    if (!item.executable) return resolve(msg`Available. ${{ hint: installHint }}`);
    return resolve(
      msg`Not authenticated on this server. Sign in with the ${{ tool: item.executable }} tool on the server host, or save a token here.`,
    );
  }
  return resolve(
    msg`Could not verify ${{ provider: item.label }}. ${{ detail: detail ?? installHint }}`,
  );
}

export type SourceControlHostSettings = NonNullable<SourceControlDefinition["settings"]>;

/** The fields a host declares, in its own order, with what its schema says about each. */
export function sourceControlHostSettingsFields(settings: SourceControlHostSettings) {
  const order = Schema.resolveAnnotations(settings)?.providerSettingsFormSchema?.order ?? [];
  const position = (key: string) => (order.includes(key) ? order.indexOf(key) : order.length);
  return Object.keys(settings.fields)
    .sort((left, right) => position(left) - position(right))
    .flatMap((key) => {
      const field = settings.fields[key]!;
      const annotations = Schema.resolveAnnotationsKey(field) ?? Schema.resolveAnnotations(field);
      const form = annotations?.providerSettingsForm ?? {};
      if (form.hidden) return [];
      return [
        {
          key,
          label: typeof annotations?.title === "string" ? annotations.title : key,
          description:
            typeof annotations?.description === "string" ? annotations.description : undefined,
          placeholder: form.placeholder,
          secret: form.control === "password",
        },
      ];
    });
}
