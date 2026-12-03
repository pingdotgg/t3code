// @effect-diagnostics-next-line nodeBuiltinImport:off -- CLI writes tunnel/profile metadata directly to ~/.mtalk/userdata/.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Path helpers for ~/.mtalk state dir.
import * as NodePath from "node:path";

import { EnvironmentId, MtalkRemoteError } from "@t3tools/contracts";
import {
  buildCreateConfigRepoUrl,
  buildGitHubAppInstallUrl,
  DEFAULT_MTALK_CONFIG_REPO_NAME,
  discoverInstalledConfigRepos,
  fetchGitHubUser,
  listPublishedEnvironmentsInRepo,
  pollGitHubDeviceFlow,
  startGitHubDeviceFlow,
  upsertProfileAndEnvironmentInRepo,
  type GitHubAuthTokens,
} from "@t3tools/shared/mtalk/githubApp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Command, Flag } from "effect/cli";

import { baseDirFlag } from "../../cli/config.ts";
import * as ServerConfig from "../../config.ts";
import {
  MTALK_TUNNEL_TOKEN_SECRET_NAME,
  normalizeTunnelHostname,
  provisionCloudflareTunnelApi,
} from "./CloudflareTunnelService.ts";
import { MTALK_GITHUB_AUTH_SECRET_NAME } from "./FleetProfileService.ts";
import { readBundledBuildInfo } from "./MtalkUpdateService.ts";

const toRemoteError = (cause: unknown) =>
  new MtalkRemoteError({
    message: cause instanceof Error ? cause.message : String(cause),
  });

const tryRemote = <A>(fn: () => Promise<A>) => Effect.tryPromise({ try: fn, catch: toRemoteError });

function readJsonFileSync<T>(filePath: string, fallback: T): T {
  try {
    if (!NodeFS.existsSync(filePath)) return fallback;
    return JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function writeJsonFileSync(filePath: string, value: unknown): void {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  NodeFS.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeSecretFileSync(stateDir: string, secretName: string, content: string): void {
  const secretsDir = NodePath.join(stateDir, "secrets");
  NodeFS.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
  const targetPath = NodePath.join(secretsDir, `${secretName}.bin`);
  NodeFS.writeFileSync(targetPath, Buffer.from(content, "utf8"), { mode: 0o600 });
}

function writeSecretJsonSync(stateDir: string, secretName: string, value: unknown): void {
  writeSecretFileSync(stateDir, secretName, JSON.stringify(value));
}

function removeSecretFileSync(stateDir: string, secretName: string): void {
  const targetPath = NodePath.join(stateDir, "secrets", `${secretName}.bin`);
  if (NodeFS.existsSync(targetPath)) NodeFS.unlinkSync(targetPath);
}

const resolveStateDirFromFlag = (baseDirOpt: Option.Option<string>) =>
  Effect.sync(() => {
    const raw = Option.isSome(baseDirOpt) ? baseDirOpt.value.trim() : "";
    const baseDir =
      raw.length === 0
        ? NodePath.join(NodeOS.homedir(), ".mtalk")
        : raw.startsWith("~/")
          ? NodePath.join(NodeOS.homedir(), raw.slice(2))
          : NodePath.resolve(raw);
    return NodePath.join(baseDir, "userdata");
  });

const tunnelSetupCommand = Command.make("setup", {
  baseDir: baseDirFlag,
  domain: Flag.String("domain").pipe(
    Flag.optional,
    Flag.withDescription("Base Cloudflare domain (e.g. example.com) for auto-provisioning."),
  ),
  slug: Flag.String("slug").pipe(
    Flag.optional,
    Flag.withDescription(
      "Machine slug -> mtalk-<slug>.<domain> (single-level subdomain for free SSL).",
    ),
  ),
  apiToken: Flag.String("api-token").pipe(
    Flag.optional,
    Flag.withDescription(
      "Scoped Cloudflare API token (Account:Cloudflare Tunnel:Edit + Zone:DNS:Edit).",
    ),
  ),
  hostname: Flag.String("hostname").pipe(
    Flag.optional,
    Flag.withDescription("Existing Cloudflare Tunnel hostname (manual token mode)."),
  ),
  token: Flag.String("token").pipe(
    Flag.optional,
    Flag.withDescription("Existing Cloudflare Tunnel connector token (manual token mode)."),
  ),
  port: Flag.Int("port").pipe(
    Flag.optional,
    Flag.withDescription(`Local mTalk port to proxy (default ${ServerConfig.DEFAULT_PORT}).`),
  ),
}).pipe(
  Command.withDescription("Configure this machine's personal Cloudflare Zero Trust Tunnel."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const stateDir = yield* resolveStateDirFromFlag(flags.baseDir);
      const localPort = Option.getOrElse(flags.port, () => ServerConfig.DEFAULT_PORT);

      let hostname: string;
      let tunnelToken: string;
      let tunnelId: string | null = null;
      let tunnelName: string | null = null;

      if (Option.isSome(flags.token) && Option.isSome(flags.hostname)) {
        const rawHostname = flags.hostname.value;
        hostname = yield* Effect.try({
          try: () => normalizeTunnelHostname(rawHostname),
          catch: toRemoteError,
        });
        tunnelToken = flags.token.value.trim();
      } else if (Option.isSome(flags.apiToken) && Option.isSome(flags.domain)) {
        const cfApiToken = flags.apiToken.value;
        const cfDomain = flags.domain.value;
        const defaultSlug = NodeOS.hostname()
          .replace(/\.local$/i, "")
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, "-");
        const slug = Option.getOrElse(flags.slug, () => defaultSlug || "mac");
        yield* Console.log(`Provisioning Cloudflare Tunnel mtalk-${slug}.${cfDomain}...`);
        const provisioned = yield* tryRemote(() =>
          provisionCloudflareTunnelApi({
            apiToken: cfApiToken,
            domain: cfDomain,
            slug,
            localPort,
          }),
        );
        hostname = provisioned.hostname;
        tunnelToken = provisioned.tunnelToken;
        tunnelId = provisioned.tunnelId;
        tunnelName = provisioned.tunnelName;
      } else {
        yield* Console.error(
          "Provide either (--api-token <cf-token> --domain <domain> [--slug <name>]) or (--hostname <host> --token <tunnel-token>).",
        );
        return;
      }

      NodeFS.mkdirSync(stateDir, { recursive: true });
      writeSecretFileSync(stateDir, MTALK_TUNNEL_TOKEN_SECRET_NAME, tunnelToken);
      writeJsonFileSync(NodePath.join(stateDir, "mtalk-tunnel.json"), {
        enabled: true,
        hostname,
        tunnelId,
        tunnelName,
      });

      yield* Console.log(`Configured Cloudflare Tunnel: https://${hostname}`);
      yield* Console.log(
        "Restart mTalk (or open Settings -> Sharing & access) to start cloudflared immediately.",
      );
    }),
  ),
);

const tunnelStatusCommand = Command.make("status", {
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Show this machine's configured Cloudflare Tunnel."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const stateDir = yield* resolveStateDirFromFlag(flags.baseDir);
      const configPath = NodePath.join(stateDir, "mtalk-tunnel.json");
      const raw = readJsonFileSync<{
        enabled?: boolean;
        hostname?: string;
        tunnelId?: string | null;
      } | null>(configPath, null);
      if (!raw) {
        yield* Console.log("No personal Cloudflare Tunnel configured.");
        return;
      }
      yield* Console.log(`Enabled:  ${raw.enabled !== false ? "yes" : "no"}`);
      yield* Console.log(`URL:      https://${raw.hostname ?? "(unknown)"}`);
      if (raw.tunnelId) yield* Console.log(`TunnelID: ${raw.tunnelId}`);
    }),
  ),
);

const tunnelRemoveCommand = Command.make("remove", {
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Remove this machine's local Cloudflare Tunnel configuration."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const stateDir = yield* resolveStateDirFromFlag(flags.baseDir);
      const configPath = NodePath.join(stateDir, "mtalk-tunnel.json");
      if (NodeFS.existsSync(configPath)) NodeFS.unlinkSync(configPath);
      removeSecretFileSync(stateDir, MTALK_TUNNEL_TOKEN_SECRET_NAME);
      yield* Console.log("Removed local Cloudflare Tunnel config and secret token.");
    }),
  ),
);

export const tunnelCommand = Command.make("tunnel").pipe(
  Command.withDescription("Manage this machine's personal Cloudflare Zero Trust Tunnel."),
  Command.withSubcommands([tunnelSetupCommand, tunnelStatusCommand, tunnelRemoveCommand]),
);

const profileLoginCommand = Command.make("login", {
  baseDir: baseDirFlag,
  clientId: Flag.String("client-id").pipe(
    Flag.optional,
    Flag.withDescription("GitHub App Client ID (or set MTALK_GITHUB_CLIENT_ID)."),
  ),
  appSlug: Flag.String("app-slug").pipe(
    Flag.optional,
    Flag.withDescription("GitHub App slug for install link hint (or set MTALK_GITHUB_APP_SLUG)."),
  ),
}).pipe(
  Command.withDescription(
    "Sign in via GitHub App Device Flow and sync your private mtalk-config repo.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const stateDir = yield* resolveStateDirFromFlag(flags.baseDir);
      const env = yield* HostProcess.Environment;
      const profilePath = NodePath.join(stateDir, "mtalk-profile.json");
      const existing = readJsonFileSync<Record<string, unknown>>(profilePath, {});
      const clientId =
        Option.getOrUndefined(flags.clientId)?.trim() ||
        env.MTALK_GITHUB_CLIENT_ID?.trim() ||
        readBundledBuildInfo().githubClientId ||
        (typeof existing.githubClientId === "string" ? existing.githubClientId.trim() : "");
      const appSlug =
        Option.getOrUndefined(flags.appSlug)?.trim() ||
        env.MTALK_GITHUB_APP_SLUG?.trim() ||
        (typeof existing.githubAppSlug === "string" ? existing.githubAppSlug.trim() : null);

      if (!clientId) {
        yield* Console.error(
          "Missing GitHub App Client ID. Pass --client-id <id> or set MTALK_GITHUB_CLIENT_ID.",
        );
        return;
      }

      yield* Console.log(
        `First time? Create a private config repo: ${buildCreateConfigRepoUrl(DEFAULT_MTALK_CONFIG_REPO_NAME)}`,
      );
      if (appSlug) {
        yield* Console.log(
          `Install the GitHub App on Only select repositories -> mtalk-config: ${buildGitHubAppInstallUrl(appSlug)}`,
        );
      }

      const started = yield* tryRemote(() => startGitHubDeviceFlow(clientId));
      yield* Console.log("");
      yield* Console.log(`Open: ${started.verificationUri}`);
      yield* Console.log(`Code: ${started.userCode}`);
      yield* Console.log("Waiting for GitHub authorization...");

      let intervalSec = Math.max(5, started.interval);
      const deadline = (yield* Clock.currentTimeMillis) + started.expiresIn * 1000;
      let tokens: GitHubAuthTokens | null = null;
      while ((yield* Clock.currentTimeMillis) < deadline) {
        yield* Effect.sleep(Duration.seconds(intervalSec));
        const polled = yield* tryRemote(() =>
          pollGitHubDeviceFlow({ clientId, deviceCode: started.deviceCode }),
        );
        if (polled.status === "authorized") {
          tokens = polled.tokens;
          break;
        }
        if (polled.status === "slow_down") {
          intervalSec = Math.max(intervalSec + 2, polled.interval);
          continue;
        }
        if (polled.status === "expired" || polled.status === "denied") {
          yield* Console.error(`GitHub sign-in ${polled.status}.`);
          return;
        }
      }

      if (!tokens) {
        yield* Console.error("GitHub device authorization timed out.");
        return;
      }

      const authTokens = tokens;
      const user = yield* tryRemote(() => fetchGitHubUser(authTokens.accessToken));
      const repos = yield* tryRemote(() => discoverInstalledConfigRepos(authTokens.accessToken));
      const selectedRepo =
        repos.find((r) => r.repo.toLowerCase() === DEFAULT_MTALK_CONFIG_REPO_NAME) ??
        repos[0] ??
        null;

      NodeFS.mkdirSync(stateDir, { recursive: true });
      writeSecretJsonSync(stateDir, MTALK_GITHUB_AUTH_SECRET_NAME, authTokens);

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const envIdPath = NodePath.join(stateDir, "environment-id");
      const tunnelPath = NodePath.join(stateDir, "mtalk-tunnel.json");
      if (selectedRepo && NodeFS.existsSync(envIdPath)) {
        const environmentId = NodeFS.readFileSync(envIdPath, "utf8").trim();
        const tunnelCfg = readJsonFileSync<{ enabled?: boolean; hostname?: string } | null>(
          tunnelPath,
          null,
        );
        const endpoints =
          tunnelCfg?.enabled && tunnelCfg.hostname
            ? [{ kind: "cloudflare" as const, url: `https://${tunnelCfg.hostname}` }]
            : [];
        if (environmentId) {
          const platform = yield* HostProcess.Platform;
          yield* tryRemote(() =>
            upsertProfileAndEnvironmentInRepo({
              accessToken: authTokens.accessToken,
              owner: selectedRepo.owner,
              repo: selectedRepo.repo,
              profileDoc: {
                version: 1,
                ownerGithubId: user.id,
                ownerLogin: user.login,
                updatedAt: nowIso,
              },
              environmentDoc: {
                version: 1,
                environmentId: EnvironmentId.make(environmentId),
                label: NodeOS.hostname().replace(/\.local$/i, "") || "mTalk",
                platform,
                endpoints,
                updatedAt: nowIso,
              },
            }),
          );
        }
      }

      const environments = selectedRepo
        ? yield* tryRemote(() =>
            listPublishedEnvironmentsInRepo({
              accessToken: authTokens.accessToken,
              owner: selectedRepo.owner,
              repo: selectedRepo.repo,
            }),
          )
        : [];

      writeJsonFileSync(profilePath, {
        ...existing,
        githubClientId: clientId,
        githubAppSlug: appSlug,
        ownerGithubId: user.id,
        ownerLogin: user.login,
        configRepo: selectedRepo,
        availableRepos: repos,
        requireDeviceApproval: existing.requireDeviceApproval === true,
        lastSyncedAt: selectedRepo ? nowIso : null,
        lastSyncError: selectedRepo
          ? null
          : "No config repository installed for this GitHub App yet.",
        environments,
      });

      yield* Console.log(`Signed in as @${user.login} (GitHub ID ${user.id}).`);
      if (selectedRepo) {
        yield* Console.log(
          `Synced config repo: ${selectedRepo.fullName} (${environments.length} fleet environment(s)).`,
        );
      } else {
        yield* Console.log(
          "No config repo found yet. Install the GitHub App on your private mtalk-config repo, then run `mtalk profile login` or sync in Settings.",
        );
      }
    }),
  ),
);

const profileStatusCommand = Command.make("status", {
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Show local GitHub fleet profile and cached environments."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const stateDir = yield* resolveStateDirFromFlag(flags.baseDir);
      const profilePath = NodePath.join(stateDir, "mtalk-profile.json");
      const raw = readJsonFileSync<{
        ownerLogin?: string | null;
        ownerGithubId?: number | null;
        configRepo?: { fullName?: string } | null;
        lastSyncedAt?: string | null;
        environments?: ReadonlyArray<{ label: string; endpoints: ReadonlyArray<{ url: string }> }>;
      } | null>(profilePath, null);
      if (!raw) {
        yield* Console.log("Not signed in to a GitHub fleet profile.");
        return;
      }
      yield* Console.log(
        `User:        ${raw.ownerLogin ? `@${raw.ownerLogin} (${raw.ownerGithubId})` : "(signed out)"}`,
      );
      yield* Console.log(`Config Repo: ${raw.configRepo?.fullName ?? "(none)"}`);
      yield* Console.log(`Last Sync:   ${raw.lastSyncedAt ?? "never"}`);
      for (const env of raw.environments ?? []) {
        yield* Console.log(
          `  - ${env.label}: ${env.endpoints.map((e) => e.url).join(", ") || "(no endpoints)"}`,
        );
      }
    }),
  ),
);

const profileLogoutCommand = Command.make("logout", {
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Sign out of your GitHub fleet profile on this machine."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const stateDir = yield* resolveStateDirFromFlag(flags.baseDir);
      const profilePath = NodePath.join(stateDir, "mtalk-profile.json");
      removeSecretFileSync(stateDir, MTALK_GITHUB_AUTH_SECRET_NAME);
      if (NodeFS.existsSync(profilePath)) NodeFS.unlinkSync(profilePath);
      yield* Console.log("Signed out of GitHub fleet profile.");
    }),
  ),
);

export const profileCommand = Command.make("profile").pipe(
  Command.withDescription("Manage your GitHub App fleet profile and private mtalk-config sync."),
  Command.withSubcommands([profileLoginCommand, profileStatusCommand, profileLogoutCommand]),
);
