import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { PullRequestReferenceSigil } from "@t3tools/contracts/pullRequest";
import { canonicalizeGitCafePullRequestUrl } from "@t3tools/source-control-definitions/registry";

import {
  changeRequestSigil,
  sourceControlClients,
  type ChangeRequestTerminology,
} from "./sourceControlClients.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const PULL_REQUEST_NUMBER_PATTERN = /^([#!]?)(\d+)$/;

/** `sigil` is the project host's own, read besides `#`. */
export function parsePullRequestReference(
  input: string,
  sigil: PullRequestReferenceSigil = "#",
): string | null {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const argument = sourceControlClients.definitions
    .map((definition) => definition.checkoutCommandArgument(trimmed))
    .find((value) => value !== null);
  const normalizedInput = argument?.replace(/^(["'])((?:(?!\1)\S)+)\1$/u, "$2") ?? trimmed;
  if (normalizedInput.length === 0) {
    return null;
  }

  if (
    sourceControlClients.definitions.some((definition) =>
      definition.isChangeRequestReference(normalizedInput),
    ) &&
    sourceControlClients.parseChangeRequestUrl(normalizedInput) !== null
  ) {
    return normalizedInput;
  }

  const numberMatch = PULL_REQUEST_NUMBER_PATTERN.exec(normalizedInput);
  if (numberMatch?.[2] && (numberMatch[1] !== "!" || sigil === "!")) {
    const number = Number(numberMatch[2]);
    return Number.isSafeInteger(number) && number > 0 ? numberMatch[2] : null;
  }

  return null;
}

/** The thread project's repository, so a bare number resolves to one of its pull requests. */
export function pullRequestLinkProject(identity: RepositoryIdentity | null | undefined) {
  if (!identity) return null;
  const repository =
    identity.displayName ??
    (identity.owner && identity.name ? `${identity.owner}/${identity.name}` : null);
  if (repository === null) return null;
  const definition = sourceControlClients.get(identity.provider ?? "unknown");
  const host = sourceControlClients.changeRequestHost(identity, definition.kind);
  return {
    host,
    repository,
    terminology: definition.changeRequest,
    sigil: changeRequestSigil(definition.kind),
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
    readonly project: {
      readonly host: string;
      readonly repository: string;
      readonly terminology: ChangeRequestTerminology;
      readonly sigil?: PullRequestReferenceSigil;
      readonly webUrl: (number: number) => string | null;
    } | null;
    readonly hasProject: (reference: ResolvedLink) => boolean;
  },
  resolve: M = mSource,
): { link: ResolvedLink } | { error: string } | null {
  const parsed =
    sourceControlClients.parseChangeRequestUrl(input.reference.trim()) !== null
      ? input.reference.trim()
      : parsePullRequestReference(input.reference, input.project?.sigil);
  if (parsed === null) return null;
  const url = sourceControlClients.parseChangeRequestUrl(parsed)?.link;
  if (url !== undefined) {
    const host = url.authority ?? url.host;
    if (!input.hasProject({ host, repository: url.repository, number: url.number, url: parsed })) {
      return {
        error: resolve(
          msg`No project in this environment can read ${{ host }}/${{ repository: url.repository }}.`,
        ),
      };
    }
    return {
      link: {
        host,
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
  const webReference =
    webUrl === null ? undefined : sourceControlClients.parseChangeRequestUrl(webUrl)?.link;
  if (webUrl === null || webReference === undefined) {
    return {
      error: resolve(
        msg`Paste a full URL; this project's host has no known ${{ changeRequest: input.project.terminology.singular }} URL.`,
      ),
    };
  }
  return {
    link: {
      host: webReference.authority ?? webReference.host,
      repository: webReference.repository,
      number: webReference.number,
      url: webUrl,
    },
  };
}
