import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
import {
  HostCredentialSettings,
  readSourceControlHostSettings,
  type SourceControlAppSignIn,
  type SourceControlDefinition,
} from "@t3tools/source-control-core/shared/definition";
import {
  isConfiguredSourceControlToken,
  PullRequestUnavailableError,
  sourceControlTokenHost,
  type ServerSettings,
  type SettingsSecretValue,
  type SourceControlAppAccessInput,
  type SourceControlProviderDiscoveryItem,
  type SourceControlProviderKind,
} from "@t3tools/contracts";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mSource, msg, type M } from "gt-i18n";

import { sourceControlInstallHintText } from "./contractLabels.ts";

export {
  isMonochromeSourceControlIcon,
  UNKNOWN_SOURCE_CONTROL_CLIENT,
  type ChangeRequestLink,
  type ChangeRequestTerminology,
  type HostAccountChoice,
  type HostCredentialSettings,
  type ParsedChangeRequestUrl,
  type ReferenceAutolink,
  type SourceControlAppSignIn,
  type SourceControlDefinition,
  type SourceControlHostCredentials,
  type SourceControlIcon,
} from "@t3tools/source-control-core/shared/definition";

export {
  readMeituanCodeMis,
  resolveMeituanCodeMis,
} from "@t3tools/source-control-definitions/registry";

export const sourceControlClients = builtInSourceControlDefinitions;

const isPullRequestUnavailable = Schema.is(PullRequestUnavailableError);

export function pullRequestAuthenticationSettingsProvider(
  failure: unknown,
): SourceControlProviderKind | undefined {
  if (
    !isPullRequestUnavailable(failure) ||
    failure.reason !== "cli-unauthenticated" ||
    failure.provider !== "bitbucket"
  ) {
    return undefined;
  }
  return failure.provider;
}

/** The saved per-hostname accounts and tokens of a host whose definition has `credentials`. */
export function readHostCredentialSettings(
  settings: Pick<ServerSettings, "sourceControlHosts">,
  kind: string,
): HostCredentialSettings {
  return readSourceControlHostSettings(HostCredentialSettings, settings.sourceControlHosts[kind]);
}

export function sourceControlHostTokenPatch(
  kind: string,
  tokens: HostCredentialSettings["tokens"],
  host: string,
  token: SettingsSecretValue,
): HostCredentialSettings["tokens"] {
  const target = sourceControlTokenHost(kind, host);
  const aliases =
    kind === "github"
      ? Object.keys(tokens).filter((key) => sourceControlTokenHost(kind, key) === target)
      : [];
  return { ...Object.fromEntries(aliases.map((key) => [key, ""])), [target]: token };
}

export function configuredSourceControlTokenHosts(
  kind: string,
  tokens: HostCredentialSettings["tokens"],
): string[] {
  return [
    ...new Set(
      Object.entries(tokens)
        .filter(([, value]) => isConfiguredSourceControlToken(value))
        .map(([host]) => sourceControlTokenHost(kind, host)),
    ),
  ];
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
  resolve: M = mSource,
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
    if (!item.executable) return resolve(msg`Available. ${{ hint: installHint }}`);
    if (auth.accounts?.some((entry) => entry.authenticated))
      return detail ?? resolve(msg`Every ${{ provider: item.label }} host is turned off.`);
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
