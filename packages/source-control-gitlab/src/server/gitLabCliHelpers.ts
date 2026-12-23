import type * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString, type VcsProcessExitFailureKind } from "@t3tools/contracts";
import { parseGitRemoteRepository } from "@t3tools/shared/git";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import type * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";

import { definition } from "../shared/definition.ts";
import type { GitLabMergeRequestSummary, GitLabRepositoryCloneUrls } from "./GitLabCli.ts";

// The create-MR endpoint has no draft attribute; GitLab reads the draft marker from the title.
// Same markers and case rule as glab's `EnsureTitlePrefix`.
export const draftTitle = (title: string) =>
  /^\s*(?:\[draft\]|\(draft\)|draft:)/i.test(title) ? title : `Draft: ${title}`;

const RawGitLabRepositoryCloneUrlsSchema = Schema.Struct({
  path_with_namespace: TrimmedNonEmptyString,
  web_url: TrimmedNonEmptyString,
  http_url_to_repo: TrimmedNonEmptyString,
  ssh_url_to_repo: TrimmedNonEmptyString,
});

const RawGitLabDefaultBranchSchema = Schema.Struct({
  default_branch: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});

export const decodeGitLabMergeRequestProject = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number, path: TrimmedNonEmptyString })),
);

export const decodeGitLabProjectPath = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ path_with_namespace: TrimmedNonEmptyString })),
);

const RawGitLabNamespaceSchema = Schema.Struct({
  id: Schema.Number,
});

export const decodeGitLabRepositoryCloneUrls = Schema.decodeEffect(
  Schema.fromJsonString(RawGitLabRepositoryCloneUrlsSchema),
);
export const decodeGitLabDefaultBranch = Schema.decodeEffect(
  Schema.fromJsonString(RawGitLabDefaultBranchSchema),
);
export const decodeGitLabNamespace = Schema.decodeEffect(
  Schema.fromJsonString(RawGitLabNamespaceSchema),
);

export function normalizeRepositoryCloneUrls(
  raw: Schema.Schema.Type<typeof RawGitLabRepositoryCloneUrlsSchema>,
): GitLabRepositoryCloneUrls {
  return {
    nameWithOwner: raw.path_with_namespace,
    url: raw.web_url,
    sshUrl: raw.ssh_url_to_repo,
  };
}

export function restStateParam(state: "open" | "closed" | "merged" | "all"): string | null {
  switch (state) {
    case "open":
      return "opened";
    case "closed":
      return "closed";
    case "merged":
      return "merged";
    case "all":
      return null;
  }
}

export function hostnameFromArgs(args: ReadonlyArray<string>): string | undefined {
  const index = args.indexOf("--hostname");
  if (index === -1) return undefined;
  const next = args[index + 1]?.trim();
  return next && next.length > 0 ? next : undefined;
}

export function argsNeedFullPath(args: ReadonlyArray<string>): boolean {
  return args.some((arg) => arg.includes(":fullpath"));
}

export function parseRemoteLines(
  stdout: string,
): { readonly host: string; readonly path: string; readonly remoteName: string } | null {
  const candidates: Array<{
    readonly host: string;
    readonly path: string;
    readonly remoteName: string;
  }> = [];
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /^(\S+)\s+(\S+)/u.exec(line.trim());
    if (!match) continue;
    const remoteName = match[1]!;
    const remoteUrl = match[2]!;
    const parsedHost = parseGitRemoteHost(remoteUrl);
    const parsedRepo = parseGitRemoteRepository(remoteUrl);
    if (parsedHost && parsedRepo) {
      candidates.push({ remoteName, host: parsedHost.host, path: parsedRepo.path });
    }
  }
  return candidates.find((entry) => entry.remoteName === "origin") ?? candidates[0] ?? null;
}

export function parseMrNumber(reference: string): number | null {
  const trimmed = reference.trim();
  const numeric = /^!?(\d+)$/u.exec(trimmed)?.[1];
  if (numeric) return Number(numeric);
  try {
    return definition.parseChangeRequestUrl(new URL(trimmed))?.number ?? null;
  } catch {
    return null;
  }
}

export function stateArgs(state: "open" | "closed" | "merged" | "all"): ReadonlyArray<string> {
  switch (state) {
    case "open":
      return [];
    case "closed":
      return ["--closed"];
    case "merged":
      return ["--merged"];
    case "all":
      return ["--all"];
  }
}

function normalizeHeadSelector(headSelector: string): string {
  const trimmed = headSelector.trim();
  const ownerBranch = /^[^:]+:(.+)$/.exec(trimmed);
  return ownerBranch?.[1]?.trim() || trimmed;
}

export function sourceRefName(input: {
  readonly headSelector: string;
  readonly source?: SourceControlProvider.SourceControlRefSelector;
}): string {
  return input.source?.refName ?? normalizeHeadSelector(input.headSelector);
}

export function toSummaryWithOptionalUpdatedAt(
  record: GitLabMergeRequestSummary & {
    readonly updatedAt: Option.Option<DateTime.Utc>;
  },
): GitLabMergeRequestSummary {
  const { updatedAt, ...summary } = record;
  return Option.isSome(updatedAt) ? { ...summary, updatedAt } : summary;
}

export function parseRepositoryPath(repository: string): {
  readonly namespacePath: string | null;
  readonly projectPath: string;
} {
  const parts: Array<string> = [];
  for (const part of repository.split("/")) {
    const trimmed = part.trim();
    if (trimmed.length > 0) {
      parts.push(trimmed);
    }
  }
  const projectPath = parts.at(-1) ?? repository.trim();
  const namespacePath = parts.length > 1 ? parts.slice(0, -1).join("/") : null;
  return { namespacePath, projectPath };
}

export function parseRepositoryLookup(repository: string): {
  readonly host: string | null;
  readonly projectPath: string;
} {
  const trimmed = repository.trim();
  if (!/^https?:\/\//i.test(trimmed)) return { host: null, projectPath: repository };
  try {
    const url = new URL(trimmed);
    const projectPath = decodeURIComponent(url.pathname)
      .replace(/\/-(?:\/.*)?$/, "")
      .replace(/^\/+|\/+$/g, "")
      .replace(/\.git$/, "");
    return projectPath.length === 0
      ? { host: null, projectPath: repository }
      : { host: url.host, projectPath };
  } catch {
    return { host: null, projectPath: repository };
  }
}

// GitLab's sentence for an endpoint's own limit, such as search. glab prints it without the status.
export const isEndpointLimit = (text: string) =>
  text.toLowerCase().includes("too many times. try again later");

// glab prints a missing resource as `404 ... Not Found (HTTP 404)`, or just `HTTP 404` when the
// response has no message, and an expired OAuth login as an `invalid_grant` refresh failure
// without suggesting `glab auth login`.
// A bare "404" is not enough: connection errors echo the request URL, which can contain those digits.
export const classifyGlabFailure = (stderr: string): VcsProcessExitFailureKind | null => {
  const normalized = stderr.toLowerCase();
  if (normalized.includes("glab auth login") || normalized.includes("invalid_grant")) {
    return "authentication";
  }

  if (isEndpointLimit(stderr)) {
    return "rate-limited";
  }

  if (normalized.includes("not found") || normalized.includes("http 404")) {
    return "not-found";
  }

  return null;
};
