export const HOST_LINE_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[a-f0-9:.]+\])(?::\d+)?$/iu;
const LOGGED_IN_PATTERN = /Logged in to .+? as\s+([^\s(]+)/iu;
const NO_TOKEN_PATTERN = /No token (?:found|provided)/iu;
const REST_ENDPOINT_PATTERN = /REST API Endpoint:\s*https?:\/\/([^/\s]+)\//iu;

export interface GitLabAuthStatusHost {
  readonly host: string;
  /** `host` as glab spells it; glab matches GITLAB_HOST to a login case-sensitively. */
  readonly configuredHost: string;
  readonly account: string | null;
  /** Also true for a login glab could not verify, such as one on an unreachable host. */
  readonly hasLogin: boolean;
  /** The host its API calls go to, which glab's `api_host` can set apart from `host`. */
  readonly apiHost: string | null;
}

export function parseGitLabAuthStatusHosts(text: string): ReadonlyArray<GitLabAuthStatusHost> {
  const hosts: GitLabAuthStatusHost[] = [];
  let currentHost: string | null = null;
  let currentLines: string[] = [];

  const flush = () => {
    if (currentHost === null) return;

    const lines = currentLines.join("\n");
    const account = LOGGED_IN_PATTERN.exec(lines)?.[1]?.trim() || null;
    const apiHost = REST_ENDPOINT_PATTERN.exec(lines)?.[1]?.toLowerCase() ?? null;
    hosts.push({
      host: currentHost.toLowerCase(),
      configuredHost: currentHost,
      account,
      hasLogin: account !== null || !NO_TOKEN_PATTERN.test(lines),
      apiHost,
    });
    currentHost = null;
    currentLines = [];
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;

    const isHostLine =
      rawLine.length === rawLine.trimStart().length && HOST_LINE_PATTERN.test(line);
    if (isHostLine) {
      flush();
      currentHost = line;
      continue;
    }

    if (currentHost !== null) {
      currentLines.push(line);
    }
  }

  flush();
  return hosts;
}

export function findAuthenticatedGitLabHost(
  hosts: ReadonlyArray<GitLabAuthStatusHost>,
): GitLabAuthStatusHost | undefined {
  return hosts.find((host) => host.account !== null);
}
