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
const listeners = new Set<() => void>();

function rebuildClientRegistry() {
  const installed: Array<SourceControlDefinition> = [];
  const seenKinds = new Set<string>();
  for (const definitions of pluginsByEnvironment.values()) {
    for (const data of definitions) {
      if (seenKinds.has(data.kind)) continue;
      seenKinds.add(data.kind);
      installed.push(fromClientSourceControlDefinition(data));
    }
  }
  if (installed.length === 0) {
    clientRegistry = builtInSourceControlDefinitions;
  } else {
    const installedKinds = installed.map(({ kind }) => kind);
    clientRegistry = makeSourceControlDefinitionRegistry(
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
