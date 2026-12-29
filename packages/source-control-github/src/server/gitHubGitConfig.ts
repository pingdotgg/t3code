import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  choosesLogin,
  type HostAccountChoice,
  hostAccountsFor,
  readSourceControlHostSettings,
} from "@t3tools/source-control-core/shared/definition";
import * as Effect from "effect/Effect";

import * as GitHubClient from "../shared/definition.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * A credential helper that runs Git's own helpers again, with `GH_TOKEN` of the login Settings
 * choose for the requested repository, so a `gh` helper answers as that login. Git runs it only
 * once a server asks for a login, and its token reaches neither hooks nor other repositories.
 */
const helper = (host: string, section: string, choice: HostAccountChoice) => {
  const select = (repository: string) =>
    ["set --", ...hostAccountsFor(choice, repository).map(quote)].join(" ");
  // Git LFS asks for a path below the repository's.
  const repositories = Object.keys(choice.repositories ?? {}).map((repository) => {
    const [path, dotGit] = [quote(repository), quote(`${repository}.git`)];
    return `${path}|${dotGit}|${path}/*|${dotGit}/*) ${select(repository)} ;;`;
  });
  const owners = Object.keys(choice.owners ?? {}).map(
    (owner) => `${quote(owner)}/*) ${select(owner)} ;;`,
  );
  return `!f() {
case "$1" in get) action=fill ;; store) action=approve ;; erase) action=reject ;; *) exit 0 ;; esac
input=$(cat)
path=$(printf '%s\\n' "$input" | sed -n 's/^path=//p' | tr '[:upper:]' '[:lower:]')
case "$path" in
${[...repositories, ...owners, `*) ${select("")} ;;`].join("\n")}
esac
i=0
while [ "$i" -lt "\${GIT_CONFIG_COUNT:-0}" ]; do
eval "key=\\$GIT_CONFIG_KEY_$i"
case "$key" in ${quote(`${section}.`)}*) export "GIT_CONFIG_KEY_$i=t3code.unused" ;; esac
i=$((i+1))
done
if [ "$action" = fill ]; then
for account in "$@"; do
token=$(GH_DEBUG= GH_PROMPT_DISABLED=1 GH_ENTERPRISE_TOKEN= GITHUB_ENTERPRISE_TOKEN= gh auth token --hostname ${quote(host)} --user "$account" 2>/dev/null)
if [ -n "$token" ]; then export GH_TOKEN="$token"; break; fi
done
fi
printf '%s\\n\\n' "$input" | git credential "$action"
}; f`;
};

/** A saved or environment token outranks the choice, as it does for agents. */
export const make = Effect.gen(function* () {
  const { settings } = yield* SourceControlHost.SourceControlHost;
  const environment = yield* HostProcess.Environment;
  return settings.get.pipe(
    Effect.map(({ sourceControlHosts }) => {
      const { hosts, tokens } = readSourceControlHostSettings(
        GitHubClient.settings,
        sourceControlHosts[GitHubClient.definition.kind],
      );
      return Object.entries(hosts).flatMap(([host, choice]) => {
        if (
          !choice.enabled ||
          !choosesLogin(choice) ||
          tokens[host] ||
          !GitHubCredentials.isGitHubHost(host) ||
          !GitHubCredentials.isGitHubDotCom(host) ||
          GitHubCredentials.environmentToken(host, environment) !== null
        ) {
          return [];
        }
        // Git reads the default port as the plain host; spelling it out sets these entries apart
        // from the user's, which the helper must still run.
        const section = `credential.https://${host}:443`;
        return [
          [`${section}.helper`, ""],
          [`${section}.useHttpPath`, "true"],
          [`${section}.helper`, helper(host, section, choice)],
        ] as const;
      });
    }),
    Effect.orElseSucceed(() => []),
    Effect.withSpan("GitHubGitConfig.read"),
  );
});
