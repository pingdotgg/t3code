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
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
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
    const broker = yield* Effect.serviceOption(TeamGitHubBroker.TeamGitHubBroker);
    const marker =
      scope?.thread !== undefined && Option.isSome(broker)
        ? yield* broker.value.resolveMcpContext(scope.thread.threadId)
        : null;
    if (
      !configured &&
      scope?.thread?.actingMemberId === undefined &&
      scope?.thread?.teamAutomation === undefined &&
      marker === null
    )
      return null;
    const authorKind =
      scope?.thread?.teamAutomation !== undefined
        ? ("team_automation" as const)
        : !configured && scope?.thread?.actingMemberId === undefined && marker !== null
          ? marker.authorKind
          : ("member" as const);
    const memberId =
      scope?.thread?.actingMemberId ??
      (scope?.client !== undefined && Option.isSome(team)
        ? Option.getOrNull(
            yield* team.value.resolveMemberIdForSession(AuthSessionId.make(scope.client.sessionId)),
          )
        : !configured
          ? (marker?.authorMemberId ?? null)
          : null);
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
      threadId: scope?.thread?.threadId ?? null,
      authorMemberId: memberId,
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
  const api = new URL(apiBaseUrl);
  const hostname = api.hostname.toLowerCase();
  const host =
    hostname === "api.github.com"
      ? "github.com"
      : hostname.startsWith("api.") && hostname.endsWith(".ghe.com")
        ? hostname.slice(4)
        : hostname;
  return api.port === "" ? host : `${host}:${api.port}`;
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
      Effect.provideService(
        SourceControlRateLimit.CredentialScope,
        `team:${pinned.credentialFingerprint}`,
      ),
    );
    if (!gitPush) return yield* run;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const env = yield* Effect.gen(function* () {
          const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
          if (Option.isNone(fsOption))
            return yield* new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Team GitHub git environment is unavailable.",
            });
          const fs = fsOption.value;
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-team-mcp-git-" });
          const broker = yield* Effect.serviceOption(TeamGitHubBroker.TeamGitHubBroker);
          if (Option.isNone(broker) || resolved.threadId === null)
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "Team GitHub pushes require an active team turn.",
            });
          const brokerEnv = yield* broker.value.prepareMcpGitEnvironment({
            threadId: resolved.threadId,
            authorKind: resolved.authorKind,
            authorMemberId: resolved.authorMemberId,
          });
          const askpass = brokerEnv.GIT_ASKPASS;
          const emptyConfig = `${directory}/gitconfig`;
          const emptyNetrc = `${directory}/.netrc`;
          yield* fs.writeFileString(emptyConfig, "");
          yield* fs.writeFileString(emptyNetrc, "");
          const allowedGitOrigin = TeamGitHubBroker.deriveAllowedGitOrigin(cred.apiBaseUrl);
          if (allowedGitOrigin === null)
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: "The configured team GitHub server does not support Git authentication.",
            });
          const allowedOrigin = allowedGitOrigin.origin;
          const sshHost = allowedGitOrigin.hostname.toLowerCase();
          const host = yield* HostProcess.Environment;
          const env: NodeJS.ProcessEnv = Object.fromEntries(
            Object.keys(host)
              .filter((key) =>
                /^(GH_|GITHUB_|GIT_|T3_TEAM_.*TOKEN)|^(NETRC|CURL_NETRC)$/i.test(key),
              )
              .map((key) => [key, undefined]),
          );
          Object.assign(env, {
            ...brokerEnv,
            NETRC: emptyNetrc,
            CURL_NETRC: emptyNetrc,
            HOME: directory,
            USERPROFILE: directory,
            XDG_CONFIG_HOME: directory,
            CURL_HOME: directory,
            GIT_ASKPASS: askpass,
            GIT_TERMINAL_PROMPT: "0",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: emptyConfig,
            GIT_CONFIG_COUNT: "8",
            GIT_ALLOW_PROTOCOL: "http:https",
            GIT_CONFIG_KEY_0: "credential.helper",
            GIT_CONFIG_VALUE_0: "",
            GIT_CONFIG_KEY_1: "http.extraHeader",
            GIT_CONFIG_VALUE_1: "",
            GIT_CONFIG_KEY_2: `url.${allowedOrigin}/.insteadOf`,
            GIT_CONFIG_VALUE_2: `git@${sshHost}:`,
            GIT_CONFIG_KEY_3: `url.${allowedOrigin}/.insteadOf`,
            GIT_CONFIG_VALUE_3: `ssh://git@${sshHost}/`,
            GIT_CONFIG_KEY_4: `http.${allowedOrigin}/.extraHeader`,
            GIT_CONFIG_VALUE_4: "",
            GIT_CONFIG_KEY_5: "core.askPass",
            GIT_CONFIG_VALUE_5: askpass,
            GIT_CONFIG_KEY_6: "protocol.ext.allow",
            GIT_CONFIG_VALUE_6: "never",
            GIT_CONFIG_KEY_7: `url.${allowedOrigin}/.insteadOf`,
            GIT_CONFIG_VALUE_7: `ssh://${sshHost}/`,
            GIT_SSH_COMMAND: "false",
            GIT_AUTHOR_NAME: cred.githubName || cred.githubLogin,
            GIT_COMMITTER_NAME: cred.githubName || cred.githubLogin,
            GIT_AUTHOR_EMAIL: cred.githubEmail || `${cred.githubLogin}@users.noreply.github.com`,
            GIT_COMMITTER_EMAIL: cred.githubEmail || `${cred.githubLogin}@users.noreply.github.com`,
          });
          return env;
        }).pipe(
          Effect.mapError((cause) =>
            isMcpFailure(cause)
              ? cause
              : new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Could not prepare isolated team GitHub authentication.",
                }),
          ),
        );
        return yield* run.pipe(Effect.provideService(McpGitEnvironment, env));
      }),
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
  "read_pull_request_guide",
]);
const DETACHED_GITHUB_TOOLS = new Set(["watch_pull_request", "write_pull_request_guides"]);
export const pinTeamGitHubTool = Effect.fn("TeamMcpGitHubAccess.pinTool")(function* <A, E, R>(
  name: string,
  effect: Effect.Effect<A, E, R>,
) {
  if (DETACHED_GITHUB_TOOLS.has(name) && (yield* resolveTeamTurnGitHubCredential()) !== null) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Background GitHub polling and review-guide generation are unavailable in team agent turns. Use pull_request_read and ci_logs with your turn's GitHub account.",
    });
  }
  return yield* PINNED_TOOLS.has(name)
    ? withTeamTurnGitHubCredential(effect, name === "pull_request_create")
    : effect;
});

export const assertTeamGitHubForwardingAllowed = Effect.fn(
  "TeamMcpGitHubAccess.assertForwardingAllowed",
)(function* (name: string) {
  if (
    (PINNED_TOOLS.has(name) || DETACHED_GITHUB_TOOLS.has(name)) &&
    (yield* resolveTeamTurnGitHubCredential()) !== null
  )
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Team GitHub tools cannot be forwarded over a peer link without the active turn's member credentials. Run the tool in the thread's own environment.",
    });
});
