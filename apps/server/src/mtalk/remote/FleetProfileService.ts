// @effect-diagnostics-next-line nodeBuiltinImport:off -- Profile metadata cache lives in ~/.mtalk/userdata/.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Path join for profile cache JSON.
import * as NodePath from "node:path";

import {
  MtalkRemoteError,
  type MtalkConfigRepoRef,
  type MtalkFleetAuthExchangeResponse,
  type MtalkProfileConfigureInput,
  type MtalkProfileMintRemotePairingInput,
  type MtalkProfilePollDeviceAuthInput,
  type MtalkProfilePollDeviceAuthResult,
  type MtalkProfileStartDeviceAuthInput,
  type MtalkProfileStartDeviceAuthResult,
  type MtalkProfileStatus,
  type MtalkPublishedEndpoint,
  type MtalkPublishedEnvironment,
} from "@t3tools/contracts";
import {
  DEFAULT_MTALK_CONFIG_REPO_NAME,
  discoverInstalledConfigRepos,
  exchangeGitHubTokenForRemotePairing,
  fetchGitHubUser,
  listPublishedEnvironmentsInRepo,
  pollGitHubDeviceFlow,
  refreshGitHubDeviceTokens,
  startGitHubDeviceFlow,
  upsertProfileAndEnvironmentInRepo,
  type GitHubAuthTokens,
} from "@t3tools/shared/mtalk/githubApp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Stream from "effect/Stream";
import {
  type EnvironmentId,
  type UsageHostChoice,
  decodeUsageHostChoice,
} from "@t3tools/contracts";
import type { UsageHostReport } from "../usage/hostConfigStream.ts";
import { readUsageHost, saveUsageHost, usageHostRecord } from "../usage/hostFile.ts";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as DirectEndpoints from "../../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as CloudflareTunnelService from "./CloudflareTunnelService.ts";
import { readBundledBuildInfo } from "./MtalkUpdateService.ts";

export const MTALK_GITHUB_AUTH_SECRET_NAME = "mtalk-github-auth";
const MTALK_PROFILE_FILENAME = "mtalk-profile.json";
const PROFILE_SYNC_INTERVAL = Duration.minutes(5);
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

interface PersistedMtalkProfileState {
  readonly usageHost: UsageHostChoice | null;
  readonly githubClientId: string | null;
  readonly githubAppSlug: string | null;
  readonly ownerGithubId: number | null;
  readonly ownerLogin: string | null;
  readonly configRepo: MtalkConfigRepoRef | null;
  readonly availableRepos: ReadonlyArray<MtalkConfigRepoRef>;
  readonly requireDeviceApproval: boolean;
  readonly lastSyncedAt: string | null;
  readonly lastSyncError: string | null;
  readonly environments: ReadonlyArray<MtalkPublishedEnvironment>;
}

const DEFAULT_PROFILE_STATE = (): PersistedMtalkProfileState => ({
  usageHost: null,
  githubClientId:
    process.env.MTALK_GITHUB_CLIENT_ID?.trim() || readBundledBuildInfo().githubClientId || null,
  githubAppSlug: process.env.MTALK_GITHUB_APP_SLUG?.trim() || null,
  ownerGithubId: null,
  ownerLogin: null,
  configRepo: null,
  availableRepos: [],
  requireDeviceApproval: false,
  lastSyncedAt: null,
  lastSyncError: null,
  environments: [],
});

function readProfileStateSync(profilePath: string): PersistedMtalkProfileState {
  const defaults = DEFAULT_PROFILE_STATE();
  try {
    if (!NodeFS.existsSync(profilePath)) return defaults;
    const raw = JSON.parse(
      NodeFS.readFileSync(profilePath, "utf8"),
    ) as Partial<PersistedMtalkProfileState>;
    return {
      usageHost: Option.getOrNull(decodeUsageHostChoice(raw.usageHost)),
      githubClientId:
        typeof raw.githubClientId === "string" && raw.githubClientId.trim()
          ? raw.githubClientId.trim()
          : defaults.githubClientId,
      githubAppSlug:
        typeof raw.githubAppSlug === "string" && raw.githubAppSlug.trim()
          ? raw.githubAppSlug.trim()
          : defaults.githubAppSlug,
      ownerGithubId: typeof raw.ownerGithubId === "number" ? raw.ownerGithubId : null,
      ownerLogin: typeof raw.ownerLogin === "string" ? raw.ownerLogin : null,
      configRepo: raw.configRepo ?? null,
      availableRepos: Array.isArray(raw.availableRepos) ? raw.availableRepos : [],
      requireDeviceApproval: raw.requireDeviceApproval === true,
      lastSyncedAt: typeof raw.lastSyncedAt === "string" ? raw.lastSyncedAt : null,
      lastSyncError: typeof raw.lastSyncError === "string" ? raw.lastSyncError : null,
      environments: Array.isArray(raw.environments) ? raw.environments : [],
    };
  } catch {
    return defaults;
  }
}

function parseStoredTokensBytes(bytes: Uint8Array): GitHubAuthTokens | null {
  try {
    const parsed = JSON.parse(Buffer.from(bytes).toString("utf8")) as Partial<GitHubAuthTokens>;
    if (typeof parsed.accessToken !== "string" || !parsed.accessToken.trim()) return null;
    return {
      accessToken: parsed.accessToken.trim(),
      refreshToken: typeof parsed.refreshToken === "string" ? parsed.refreshToken : null,
      expiresAtEpochMs:
        typeof parsed.expiresAtEpochMs === "number" ? parsed.expiresAtEpochMs : null,
      refreshTokenExpiresAtEpochMs:
        typeof parsed.refreshTokenExpiresAtEpochMs === "number"
          ? parsed.refreshTokenExpiresAtEpochMs
          : null,
    };
  } catch {
    return null;
  }
}

function encodeStoredTokensBytes(tokens: GitHubAuthTokens): Uint8Array {
  return Buffer.from(JSON.stringify(tokens), "utf8");
}

function writeProfileStateSync(profilePath: string, state: PersistedMtalkProfileState): void {
  NodeFS.mkdirSync(NodePath.dirname(profilePath), { recursive: true });
  NodeFS.writeFileSync(profilePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function pickDefaultConfigRepo(
  repos: ReadonlyArray<MtalkConfigRepoRef>,
  previous: MtalkConfigRepoRef | null,
): MtalkConfigRepoRef | null {
  if (previous) {
    const match = repos.find((r) => r.fullName === previous.fullName);
    if (match) return match;
  }
  const exact = repos.find((r) => r.repo.toLowerCase() === DEFAULT_MTALK_CONFIG_REPO_NAME);
  if (exact) return exact;
  if (repos.length === 1) return repos[0]!;
  return repos[0] ?? null;
}

export type OwnerTokenVerificationResult =
  | { readonly ok: true; readonly ownerGithubId: number; readonly ownerLogin: string }
  | {
      readonly ok: false;
      readonly status: 401 | 403;
      readonly code: "owner_not_configured" | "invalid_github_token" | "github_user_mismatch";
      readonly message: string;
    };

export interface FleetProfileServiceShape {
  readonly usageHostState: Effect.Effect<UsageHostReport>;
  readonly usageHostChanges: Stream.Stream<UsageHostReport>;
  readonly setUsageHost: (
    environmentId: EnvironmentId | null,
  ) => Effect.Effect<UsageHostChoice, MtalkRemoteError>;
  readonly status: () => Effect.Effect<MtalkProfileStatus, MtalkRemoteError>;
  readonly startDeviceAuth: (
    input: MtalkProfileStartDeviceAuthInput,
  ) => Effect.Effect<MtalkProfileStartDeviceAuthResult, MtalkRemoteError>;
  readonly pollDeviceAuth: (
    input: MtalkProfilePollDeviceAuthInput,
  ) => Effect.Effect<MtalkProfilePollDeviceAuthResult, MtalkRemoteError>;
  readonly configure: (
    input: MtalkProfileConfigureInput,
  ) => Effect.Effect<MtalkProfileStatus, MtalkRemoteError>;
  readonly syncNow: () => Effect.Effect<MtalkProfileStatus, MtalkRemoteError>;
  readonly signOut: () => Effect.Effect<MtalkProfileStatus, MtalkRemoteError>;
  readonly mintRemotePairing: (
    input: MtalkProfileMintRemotePairingInput,
  ) => Effect.Effect<MtalkFleetAuthExchangeResponse, MtalkRemoteError>;
  readonly verifyOwnerToken: (
    githubAccessToken: string,
  ) => Effect.Effect<OwnerTokenVerificationResult>;
}

export class FleetProfileService extends Context.Service<
  FleetProfileService,
  FleetProfileServiceShape
>()("t3/mtalk/remote/FleetProfileService") {}

const make = Effect.fn("FleetProfileService.make")(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const directEndpoints = yield* DirectEndpoints.DirectEndpoints;
  const tunnelService = yield* CloudflareTunnelService.CloudflareTunnelService;

  const localEnvironmentId = yield* serverEnvironment.getEnvironmentId;
  const profilePath = NodePath.join(serverConfig.stateDir, MTALK_PROFILE_FILENAME);
  const stateRef = yield* SubscriptionRef.make<PersistedMtalkProfileState>(
    readProfileStateSync(profilePath),
  );

  const persistState = (
    updater: (prev: PersistedMtalkProfileState) => PersistedMtalkProfileState,
  ) =>
    SubscriptionRef.updateAndGet(stateRef, updater).pipe(
      Effect.tap((next) => Effect.sync(() => writeProfileStateSync(profilePath, next))),
    );

  const readStoredTokens = (): Effect.Effect<GitHubAuthTokens | null> =>
    secretStore.get(MTALK_GITHUB_AUTH_SECRET_NAME).pipe(
      Effect.map((opt) => (Option.isSome(opt) ? parseStoredTokensBytes(opt.value) : null)),
      Effect.orElseSucceed(() => null),
    );

  const saveStoredTokens = (tokens: GitHubAuthTokens) =>
    secretStore
      .set(MTALK_GITHUB_AUTH_SECRET_NAME, encodeStoredTokensBytes(tokens))
      .pipe(
        Effect.mapError(
          (err) => new MtalkRemoteError({ message: `Failed to store GitHub auth: ${err.message}` }),
        ),
      );

  const getValidAccessToken = Effect.fn("FleetProfileService.getValidAccessToken")(function* () {
    const tokens = yield* readStoredTokens();
    if (!tokens) return null;
    const now = yield* Clock.currentTimeMillis;
    const needsRefresh =
      tokens.expiresAtEpochMs !== null && tokens.expiresAtEpochMs - now < TOKEN_REFRESH_MARGIN_MS;
    if (!needsRefresh) return tokens.accessToken;
    if (!tokens.refreshToken) return tokens.accessToken;

    const state = yield* SubscriptionRef.get(stateRef);
    if (!state.githubClientId) return tokens.accessToken;
    const refreshed = yield* Effect.tryPromise({
      try: () =>
        refreshGitHubDeviceTokens({
          clientId: state.githubClientId!,
          refreshToken: tokens.refreshToken!,
        }),
      catch: (cause) =>
        new MtalkRemoteError({
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    yield* saveStoredTokens(refreshed);
    return refreshed.accessToken;
  });

  const toStatus = (state: PersistedMtalkProfileState, hasToken: boolean): MtalkProfileStatus => ({
    signedIn: hasToken && state.ownerGithubId !== null,
    githubClientId: state.githubClientId,
    githubAppSlug: state.githubAppSlug,
    ownerGithubId: state.ownerGithubId,
    ownerLogin: state.ownerLogin,
    configRepo: state.configRepo,
    availableRepos: state.availableRepos,
    requireDeviceApproval: state.requireDeviceApproval,
    lastSyncedAt: state.lastSyncedAt,
    lastSyncError: state.lastSyncError,
    localEnvironmentId,
    environments: state.environments,
  });

  const usageHostReport = (
    state: PersistedMtalkProfileState,
    hasToken: boolean,
  ): UsageHostReport => {
    const writable =
      hasToken &&
      state.ownerGithubId !== null &&
      state.configRepo !== null &&
      state.lastSyncError === null;
    return { mtalkUsageHost: writable ? state.usageHost : null, mtalkUsageHostWritable: writable };
  };

  const collectLocalEndpoints = Effect.fn("FleetProfileService.collectLocalEndpoints")(
    function* (): Effect.fn.Return<ReadonlyArray<MtalkPublishedEndpoint>> {
      const endpoints: MtalkPublishedEndpoint[] = [];
      const seen = new Set<string>();
      const pushUnique = (kind: MtalkPublishedEndpoint["kind"], rawUrl: string) => {
        const url = rawUrl.replace(/\/+$/, "");
        if (!url || seen.has(url)) return;
        seen.add(url);
        endpoints.push({ kind, url });
      };

      const tunnelUrl = yield* tunnelService.getPublicUrl();
      if (tunnelUrl) pushUnique("cloudflare", tunnelUrl);

      const direct = yield* directEndpoints.resolveAvailable();
      for (const ep of direct) {
        if (ep.kind === "tailnet") pushUnique("tailscale", ep.httpBaseUrl);
        else if (ep.kind === "lan") pushUnique("lan", ep.httpBaseUrl);
      }
      return endpoints;
    },
  );

  const syncNow: FleetProfileServiceShape["syncNow"] = Effect.fn("FleetProfileService.syncNow")(
    function* () {
      const accessToken = yield* getValidAccessToken();
      const state = yield* SubscriptionRef.get(stateRef);
      if (!accessToken || state.ownerGithubId === null || state.ownerLogin === null) {
        return toStatus(state, false);
      }

      const localEndpoints = yield* collectLocalEndpoints();
      const platform = yield* HostProcess.Platform;
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const synced = yield* Effect.tryPromise({
        try: async () => {
          const repos = await discoverInstalledConfigRepos(accessToken);
          const selectedRepo = pickDefaultConfigRepo(repos, state.configRepo);
          if (!selectedRepo) {
            return {
              repos,
              selectedRepo: null,
              environments: state.environments,
              error:
                "No repository is installed for this GitHub App yet. Create a private mtalk-config repo and install the GitHub App on it.",
            };
          }
          const label =
            NodeOS.hostname()
              .replace(/\.local$/i, "")
              .trim() || "mTalk Mac";

          await upsertProfileAndEnvironmentInRepo({
            accessToken,
            owner: selectedRepo.owner,
            repo: selectedRepo.repo,
            profileDoc: {
              version: 1,
              ownerGithubId: state.ownerGithubId!,
              ownerLogin: state.ownerLogin!,
              updatedAt: nowIso,
            },
            environmentDoc: {
              version: 1,
              environmentId: localEnvironmentId,
              label,
              platform,
              endpoints: localEndpoints,
              updatedAt: nowIso,
            },
          });

          const environments = await listPublishedEnvironmentsInRepo({
            accessToken,
            owner: selectedRepo.owner,
            repo: selectedRepo.repo,
          });
          const usageHost = await readUsageHost({
            accessToken,
            owner: selectedRepo.owner,
            repo: selectedRepo.repo,
          });
          return { repos, selectedRepo, environments, usageHost, error: null };
        },
        catch: (cause) =>
          new MtalkRemoteError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      }).pipe(
        Effect.tapError((err) =>
          persistState((prev) => ({
            ...prev,
            lastSyncError: err.message,
          })),
        ),
      );

      const next = yield* persistState((prev) => ({
        ...prev,
        availableRepos: synced.repos,
        configRepo: synced.selectedRepo,
        environments: synced.environments,
        usageHost:
          prev.configRepo?.fullName === synced.selectedRepo?.fullName &&
          prev.usageHost &&
          (!synced.usageHost ||
            Date.parse(prev.usageHost.savedAt) > Date.parse(synced.usageHost.savedAt))
            ? prev.usageHost
            : (synced.usageHost ?? null),
        lastSyncedAt: synced.error ? prev.lastSyncedAt : nowIso,
        lastSyncError: synced.error,
      }));
      return toStatus(next, true);
    },
  );

  // Periodic background sync (every 5 minutes) when signed in.
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      const tokens = yield* readStoredTokens();
      if (!tokens) return;
      yield* syncNow().pipe(Effect.ignore);
    }).pipe(Effect.repeat(Schedule.spaced(PROFILE_SYNC_INTERVAL))),
  );

  const status: FleetProfileServiceShape["status"] = Effect.fn("FleetProfileService.status")(
    function* () {
      const state = yield* SubscriptionRef.get(stateRef);
      const tokens = yield* readStoredTokens();
      return toStatus(state, tokens !== null);
    },
  );

  const startDeviceAuth: FleetProfileServiceShape["startDeviceAuth"] = Effect.fn(
    "FleetProfileService.startDeviceAuth",
  )(function* (input) {
    const state = yield* SubscriptionRef.get(stateRef);
    const clientId = input.githubClientId?.trim() || state.githubClientId;
    const appSlug = input.githubAppSlug?.trim() || state.githubAppSlug;
    if (!clientId) {
      return yield* new MtalkRemoteError({
        message:
          "GitHub App Client ID is not configured. Enter your GitHub App Client ID (or set MTALK_GITHUB_CLIENT_ID) first.",
      });
    }
    if (clientId !== state.githubClientId || appSlug !== state.githubAppSlug) {
      yield* persistState((prev) => ({
        ...prev,
        githubClientId: clientId,
        githubAppSlug: appSlug,
      }));
    }
    return yield* Effect.tryPromise({
      try: () => startGitHubDeviceFlow(clientId),
      catch: (cause) =>
        new MtalkRemoteError({
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
  });

  const pollDeviceAuth: FleetProfileServiceShape["pollDeviceAuth"] = Effect.fn(
    "FleetProfileService.pollDeviceAuth",
  )(function* (input) {
    const state = yield* SubscriptionRef.get(stateRef);
    const clientId = input.githubClientId?.trim() || state.githubClientId;
    if (!clientId) {
      return yield* new MtalkRemoteError({
        message: "GitHub App Client ID is not configured.",
      });
    }
    const pollResult = yield* Effect.tryPromise({
      try: () => pollGitHubDeviceFlow({ clientId, deviceCode: input.deviceCode }),
      catch: (cause) =>
        new MtalkRemoteError({
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    if (pollResult.status !== "authorized") {
      return pollResult;
    }

    yield* saveStoredTokens(pollResult.tokens);
    const user = yield* Effect.tryPromise({
      try: () => fetchGitHubUser(pollResult.tokens.accessToken),
      catch: (cause) =>
        new MtalkRemoteError({
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    yield* persistState((prev) => ({
      ...prev,
      githubClientId: clientId,
      ownerGithubId: user.id,
      ownerLogin: user.login,
      lastSyncError: null,
    }));

    const syncedStatus = yield* syncNow().pipe(Effect.catch(() => status()));
    return {
      status: "authorized" as const,
      profile: syncedStatus,
    };
  });

  const configure: FleetProfileServiceShape["configure"] = Effect.fn(
    "FleetProfileService.configure",
  )(function* (input) {
    const next = yield* persistState((prev) => {
      const nextRepo =
        input.configRepoFullName === undefined
          ? prev.configRepo
          : input.configRepoFullName === null
            ? null
            : (prev.availableRepos.find((r) => r.fullName === input.configRepoFullName) ??
              prev.configRepo);
      return {
        ...prev,
        usageHost: nextRepo?.fullName === prev.configRepo?.fullName ? prev.usageHost : null,
        githubClientId:
          input.githubClientId === undefined
            ? prev.githubClientId
            : input.githubClientId?.trim() || null,
        githubAppSlug:
          input.githubAppSlug === undefined
            ? prev.githubAppSlug
            : input.githubAppSlug?.trim() || null,
        configRepo: nextRepo,
        requireDeviceApproval:
          input.requireDeviceApproval === undefined
            ? prev.requireDeviceApproval
            : input.requireDeviceApproval,
      };
    });
    const tokens = yield* readStoredTokens();
    return toStatus(next, tokens !== null);
  });

  const setUsageHost: FleetProfileServiceShape["setUsageHost"] = Effect.fn(
    "FleetProfileService.setUsageHost",
  )(function* (environmentId) {
    const accessToken = yield* getValidAccessToken();
    let state = yield* SubscriptionRef.get(stateRef);
    if (!accessToken || !state.configRepo)
      return yield* new MtalkRemoteError({
        message: "Sign in to GitHub and select a config repository first.",
      });
    if (
      environmentId !== null &&
      !state.environments.some((entry) => entry.environmentId === environmentId)
    ) {
      yield* syncNow();
      state = yield* SubscriptionRef.get(stateRef);
    }
    const environment = state.environments.find((entry) => entry.environmentId === environmentId);
    if (environmentId !== null && !environment)
      return yield* new MtalkRemoteError({ message: "Sync the fleet before choosing this Mac." });
    const choice = usageHostRecord(
      environmentId,
      environment?.label ?? null,
      DateTime.formatIso(yield* DateTime.now),
    );
    const saved = yield* Effect.tryPromise({
      try: () =>
        saveUsageHost(
          { accessToken, owner: state.configRepo!.owner, repo: state.configRepo!.repo },
          choice,
        ),
      catch: (cause) =>
        new MtalkRemoteError({ message: cause instanceof Error ? cause.message : String(cause) }),
    });
    yield* persistState((prev) => ({
      ...prev,
      usageHost:
        prev.usageHost && Date.parse(prev.usageHost.savedAt) > Date.parse(saved.savedAt)
          ? prev.usageHost
          : saved,
      lastSyncError: null,
    }));
    return saved;
  });

  const signOut: FleetProfileServiceShape["signOut"] = Effect.fn("FleetProfileService.signOut")(
    function* () {
      yield* secretStore.remove(MTALK_GITHUB_AUTH_SECRET_NAME).pipe(Effect.ignore);
      const next = yield* persistState((prev) => ({
        ...prev,
        usageHost: null,
        ownerGithubId: null,
        ownerLogin: null,
        configRepo: null,
        availableRepos: [],
        lastSyncedAt: null,
        lastSyncError: null,
        environments: [],
      }));
      return toStatus(next, false);
    },
  );

  const mintRemotePairing: FleetProfileServiceShape["mintRemotePairing"] = Effect.fn(
    "FleetProfileService.mintRemotePairing",
  )(function* (input) {
    const accessToken = yield* getValidAccessToken();
    if (!accessToken) {
      return yield* new MtalkRemoteError({
        message: "Sign in with GitHub first to connect to fleet environments.",
      });
    }
    const response = yield* Effect.tryPromise({
      try: () =>
        exchangeGitHubTokenForRemotePairing({
          targetBaseUrl: input.targetBaseUrl,
          githubAccessToken: accessToken,
          ...(input.clientLabel ? { clientLabel: input.clientLabel } : {}),
          ...(input.purpose ? { purpose: input.purpose } : {}),
        }),
      catch: (cause) =>
        new MtalkRemoteError({
          message: cause instanceof Error ? cause.message : String(cause),
        }),
    });
    if (
      input.expectedEnvironmentId !== undefined &&
      response.environmentId !== input.expectedEnvironmentId
    ) {
      return yield* new MtalkRemoteError({
        message: `Endpoint answered as ${response.label} (${response.environmentId}), not the expected environment.`,
      });
    }
    return response;
  });

  const verifyOwnerToken: FleetProfileServiceShape["verifyOwnerToken"] = Effect.fn(
    "FleetProfileService.verifyOwnerToken",
  )(function* (githubAccessToken) {
    const state = yield* SubscriptionRef.get(stateRef);
    if (state.ownerGithubId === null) {
      return {
        ok: false as const,
        status: 403 as const,
        code: "owner_not_configured" as const,
        message: "This mTalk environment has no GitHub owner signed in yet.",
      };
    }
    const userResult = yield* Effect.tryPromise({
      try: () => fetchGitHubUser(githubAccessToken),
      catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
    }).pipe(Effect.result);

    if (userResult._tag === "Failure") {
      return {
        ok: false as const,
        status: 401 as const,
        code: "invalid_github_token" as const,
        message: "GitHub rejected the supplied access token.",
      };
    }
    if (userResult.success.id !== state.ownerGithubId) {
      return {
        ok: false as const,
        status: 403 as const,
        code: "github_user_mismatch" as const,
        message: "Signed-in GitHub user does not match this environment's owner.",
      };
    }
    return {
      ok: true as const,
      ownerGithubId: userResult.success.id,
      ownerLogin: userResult.success.login,
    };
  });

  return FleetProfileService.of({
    status,
    startDeviceAuth,
    pollDeviceAuth,
    configure,
    syncNow,
    signOut,
    mintRemotePairing,
    verifyOwnerToken,
    setUsageHost,
    usageHostState: SubscriptionRef.get(stateRef).pipe(
      Effect.flatMap((state) =>
        readStoredTokens().pipe(Effect.map((tokens) => usageHostReport(state, tokens !== null))),
      ),
    ),
    usageHostChanges: SubscriptionRef.changes(stateRef).pipe(
      Stream.mapEffect((state) =>
        readStoredTokens().pipe(Effect.map((tokens) => usageHostReport(state, tokens !== null))),
      ),
      Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
    ),
  });
});

export const layer = Layer.effect(FleetProfileService, make());
