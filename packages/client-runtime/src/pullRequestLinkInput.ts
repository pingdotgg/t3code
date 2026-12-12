import type { RepositoryIdentity } from "@t3tools/contracts";
import { canonicalizeGitCafePullRequestUrl } from "@t3tools/source-control-definitions/registry";

import {
  sourceControlClientsForEnvironment,
  type ChangeRequestTerminology,
} from "./sourceControlClients.ts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const PULL_REQUEST_NUMBER_PATTERN = /^#?(\d+)$/;

export function parsePullRequestReference(
  input: string,
  environmentId?: string | null,
): string | null {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const clients = sourceControlClientsForEnvironment(environmentId);

  const normalizedInput =
    clients.definitions
      .map((definition) => definition.checkoutCommandArgument(trimmed))
      .find((argument) => argument !== null) ?? trimmed;
  if (normalizedInput.length === 0) {
    return null;
  }

  if (
    clients.definitions.some((definition) => definition.isChangeRequestReference(normalizedInput))
  ) {
    return normalizedInput;
  }

  const numberMatch = PULL_REQUEST_NUMBER_PATTERN.exec(normalizedInput);
  if (numberMatch?.[1]) {
    return numberMatch[1];
  }

  return null;
}

/** The thread project's repository, so a bare number resolves to one of its pull requests. */
export function pullRequestLinkProject(
  identity: RepositoryIdentity | null | undefined,
  environmentId?: string | null,
) {
  if (!identity) return null;
  const repository =
    identity.displayName ??
    (identity.owner && identity.name ? `${identity.owner}/${identity.name}` : null);
  if (repository === null) return null;
  const clients = sourceControlClientsForEnvironment(environmentId);
  const definition = clients.get(identity.provider ?? "unknown");
  const host = clients.changeRequestHost(identity, definition.kind);
  return {
    host,
    repository,
    terminology: definition.changeRequest,
    webUrl: (number: number) =>
      definition.changeRequestUrl({
        host,
        repository,
        number,
        remoteUrl: identity.locator.remoteUrl,
        webUrl: identity.webUrl,
      }),
  };
}

interface ResolvedLink {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

export function resolveLinkPullRequestInput(
  input: {
    readonly reference: string;
    readonly environmentId?: string | null;
    readonly project: {
      readonly host: string;
      readonly repository: string;
      readonly terminology: ChangeRequestTerminology;
      readonly webUrl: (number: number) => string | null;
    } | null;
    readonly hasProject: (reference: ResolvedLink) => boolean;
  },
  resolve: M = mFallback,
): { link: ResolvedLink } | { error: string } | null {
  const clients = sourceControlClientsForEnvironment(input.environmentId);
  const parsed =
    clients.parseChangeRequestUrl(input.reference.trim()) !== null
      ? input.reference.trim()
      : parsePullRequestReference(input.reference, input.environmentId);
  if (parsed === null) return null;
  const url = clients.parseChangeRequestUrl(parsed)?.link;
  if (url !== undefined) {
    if (!input.hasProject({ ...url, url: parsed })) {
      return {
        error: resolve(
          msg`No project in this environment can read ${{ host: url.host }}/${{ repository: url.repository }}.`,
        ),
      };
    }
    return {
      link: {
        host: url.host,
        repository: url.repository,
        number: url.number,
        url: canonicalizeGitCafePullRequestUrl(parsed),
      },
    };
  }
  const number = Number(parsed);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  if (input.project === null) {
    return {
      error: resolve(
        msg(
          "Paste the full pull request URL; this thread has no repository to resolve the number against.",
        ),
      ),
    };
  }
  const webUrl = input.project.webUrl(number);
  const webReference = webUrl === null ? undefined : clients.parseChangeRequestUrl(webUrl)?.link;
  if (webUrl === null || webReference === undefined) {
    return {
      error: resolve(
        msg`Paste a full URL; this project's host has no known ${{ changeRequest: input.project.terminology.singular }} URL.`,
      ),
    };
  }
  return {
    link: {
      host: webReference.host,
      repository: webReference.repository,
      number: webReference.number,
      url: webUrl,
    },
  };
}
