import { AuthSessionId, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Credential fingerprints match the broker SHA-256 hashes.
import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";
import * as TeamGitHubRepository from "./TeamGitHubRepository.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as GitHubRequestPolicy from "@t3tools/source-control-github/server/GitHubRequestPolicy";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as TeamService from "./TeamService.ts";
import * as TeamGitHubBroker from "./TeamGitHubBroker.ts";
import { McpGitEnvironment } from "./mcpGitEnvironment.ts";

const GITHUB_SETUP_HINT =
  "No GitHub account is connected for your team member profile. Connect GitHub in Settings → Teams → Providers & GitHub.";

export const resolveTeamTurnGitHubCredential = Effect.fn("TeamMcpGitHubAccess.resolveCredential")(
  function* () {
    const context = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    const scope = Option.getOrUndefined(context);
    const team = yield* Effect.serviceOption(TeamService.TeamService);
    const configured = Option.isSome(team) && (yield* team.value.isTeamConfigured());
    if (
      !configured &&
      scope?.thread?.actingMemberId === undefined &&
      scope?.thread?.teamAutomation === undefined
    )
      return null;
    const authorKind =
      scope?.thread?.teamAutomation === undefined
        ? ("member" as const)
        : ("team_automation" as const);
    const memberId =
      scope?.thread?.actingMemberId ??
      (scope?.client !== undefined && Option.isSome(team)
        ? Option.getOrNull(
            yield* team.value.resolveMemberIdForSession(AuthSessionId.make(scope.client.sessionId)),
          )
        : null);
    const broker = yield* Effect.serviceOption(TeamGitHubBroker.TeamGitHubBroker);
    const credential = Option.isNone(broker)
      ? null
      : yield* broker.value.resolveMcpCredential({
          ...(scope?.thread === undefined
            ? {}
            : {
                threadId: scope.thread.threadId,
              }),
          authorKind,
          authorMemberId: memberId,
        });
    const githubRepository = yield* Effect.serviceOption(TeamGitHubRepository.TeamGitHubRepository);
    const record =
      memberId !== null && Option.isSome(githubRepository)
        ? yield* githubRepository.value
            .getMemberCredential(memberId)
            .pipe(Effect.orElseSucceed(() => Option.none()))
        : Option.none();
    const needsReconnect = Option.isSome(record) && record.value.needsReconnect === true;
    return {
      credential,
      authorKind,
      needsReconnect,
      hint: needsReconnect
        ? "GitHub reconnect required. Connect GitHub again in Settings → Teams → Providers & GitHub."
        : authorKind === "team_automation"
          ? "No team automation GitHub account is configured for this team."
          : GITHUB_SETUP_HINT,
    };
  },
);

export function githubHost(apiBaseUrl: string) {
  const host = new URL(apiBaseUrl).host.toLowerCase();
  return host === "api.github.com"
    ? "github.com"
    : host.startsWith("api.") && host.endsWith(".ghe.com")
      ? host.slice(4)
      : host;
}

export const withTeamTurnGitHubCredential = Effect.fn("TeamMcpGitHubAccess.withCredential")(
  function* <A, E, R>(effect: Effect.Effect<A, E, R>, gitPush = false) {
    const resolved = yield* resolveTeamTurnGitHubCredential();
    if (resolved === null) return yield* effect;
    const cred = resolved.credential;
    if (cred === null)
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: resolved.hint,
      });
    const pinned = {
      host: githubHost(cred.apiBaseUrl),
      token: Redacted.make(cred.token),
      apiBaseUrl: cred.apiBaseUrl,
      credentialFingerprint: NodeCrypto.createHash("sha256").update(cred.token).digest("hex"),
    };
    const run = effect.pipe(
      Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, pinned),
    );
    if (!gitPush) return yield* run;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
        if (Option.isNone(fsOption))
          return yield* new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: "Team GitHub git environment is unavailable.",
          });
        const fs = fsOption.value;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-team-mcp-git-" });
        const platform = yield* HostProcess.Platform;
        const askpass = `${directory}/askpass${platform === "win32" ? ".cmd" : ""}`;
        const script = `${directory}/askpass.cjs`;
        const emptyConfig = `${directory}/gitconfig`;
        yield* fs.writeFileString(emptyConfig, "");
        const allowedOrigin = TeamGitHubBroker.deriveAllowedGitOrigin(cred.apiBaseUrl)?.origin;
        const executable = yield* HostProcess.ExecutablePath;
        yield* fs.writeFileString(
          script,
          `#!${executable}
const match = /^\\s*(username|password)\\s+for\\s+['"]?([a-zA-Z][a-zA-Z0-9+.-]*:\\/\\/[^'"\\s]+)['"]?\\s*:?\\s*$/i.exec(process.argv[2] || "");
if (!match) process.exit(1);
try { if (new URL(match[2]).origin !== process.env.T3_TEAM_MCP_GITHUB_ORIGIN) process.exit(1); } catch { process.exit(1); }
process.stdout.write((match[1].toLowerCase() === "username" ? "x-access-token" : process.env.T3_TEAM_MCP_GITHUB_TOKEN || "") + "\\n");
`,
        );
        yield* fs.writeFileString(
          askpass,
          platform === "win32"
            ? `@echo off\r\n"${executable}" "${script}" "%~1"\r\n`
            : `#!/bin/sh\nexec '${executable.replaceAll("'", "'\\''")}' '${script.replaceAll("'", "'\\''")}' "$@"\n`,
        );
        yield* fs.chmod(askpass, 0o700);
        const host = yield* HostProcess.Environment;
        const env: NodeJS.ProcessEnv = Object.fromEntries(
          Object.keys(host)
            .filter((key) => /^(GH_|GITHUB_|GIT_)/i.test(key))
            .map((key) => [key, undefined]),
        );
        Object.assign(env, {
          HOME: directory,
          USERPROFILE: directory,
          XDG_CONFIG_HOME: directory,
          CURL_HOME: directory,
          GIT_ASKPASS: askpass,
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: emptyConfig,
          GIT_CONFIG_COUNT: "6",
          GIT_CONFIG_KEY_0: "credential.helper",
          GIT_CONFIG_VALUE_0: "",
          GIT_CONFIG_KEY_1: "http.extraHeader",
          GIT_CONFIG_VALUE_1: "",
          GIT_CONFIG_KEY_2: `url.https://${pinned.host}/.insteadOf`,
          GIT_CONFIG_VALUE_2: `git@${pinned.host}:`,
          GIT_CONFIG_KEY_3: `url.https://${pinned.host}/.insteadOf`,
          GIT_CONFIG_VALUE_3: `ssh://git@${pinned.host}/`,
          GIT_CONFIG_KEY_4: `http.${allowedOrigin}/.extraHeader`,
          GIT_CONFIG_VALUE_4: "",
          GIT_CONFIG_KEY_5: "core.askPass",
          GIT_CONFIG_VALUE_5: askpass,
          GIT_SSH_COMMAND: "false",
          T3_TEAM_MCP_GITHUB_ORIGIN: allowedOrigin,
          T3_TEAM_MCP_GITHUB_TOKEN: cred.token,
          GIT_AUTHOR_NAME: cred.githubName || cred.githubLogin,
          GIT_COMMITTER_NAME: cred.githubName || cred.githubLogin,
          GIT_AUTHOR_EMAIL: cred.githubEmail || `${cred.githubLogin}@users.noreply.github.com`,
          GIT_COMMITTER_EMAIL: cred.githubEmail || `${cred.githubLogin}@users.noreply.github.com`,
        });
        return yield* run.pipe(Effect.provideService(McpGitEnvironment, env));
      }),
    ).pipe(
      Effect.mapError((cause) =>
        isMcpFailure(cause)
          ? cause
          : new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Could not prepare isolated team GitHub authentication.",
            }),
      ),
    );
  },
);

const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const PINNED_TOOLS = new Set([
  "pull_request_read",
  "pull_request_list",
  "pull_request_create",
  "pull_request_update",
  "pull_request_respond",
  "pull_request_review",
  "pull_request_merge",
  "ci_logs",
  "ci_rerun",
  "list_issues",
  "read_issue",
  "create_issue",
  "comment_on_issue",
  "set_issue_state",
  "link_issue",
  "link_pull_request",
  "link_pull_requests",
]);
export const pinTeamGitHubTool = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) =>
  PINNED_TOOLS.has(name)
    ? withTeamTurnGitHubCredential(effect, name === "pull_request_create")
    : effect;
