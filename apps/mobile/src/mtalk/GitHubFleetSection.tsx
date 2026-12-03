import type { MtalkConfigRepoRef, MtalkPublishedEnvironment } from "@t3tools/contracts";
import { sortPublishedEndpoints } from "@t3tools/client-runtime/mtalk/remote";
import {
  buildCreateConfigRepoUrl,
  DEFAULT_MTALK_CONFIG_REPO_NAME,
  discoverInstalledConfigRepos,
  exchangeGitHubTokenForRemotePairing,
  fetchGitHubUser,
  listPublishedEnvironmentsInRepo,
  pollGitHubDeviceFlow,
  refreshGitHubDeviceTokens,
  startGitHubDeviceFlow,
  type GitHubAuthTokens,
  type GitHubDeviceCodeResponse,
} from "@t3tools/shared/mtalk/githubApp";
import * as SecureStore from "expo-secure-store";
import { T, useGT, Var } from "gt-react-native";
import { useCallback, useEffect, useState } from "react";
import { Linking, Pressable, View } from "react-native";

import { AppText as Text, AppTextInput } from "../components/ui/AppText";
import { buildPairingUrl } from "../features/connection/pairing";

const STORAGE_KEY_TOKENS = "mtalk.github.tokens.v1";
const STORAGE_KEY_PROFILE = "mtalk.github.profile.v1";
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

interface CachedMobileProfile {
  readonly githubClientId: string;
  readonly ownerLogin: string;
  readonly configRepo: MtalkConfigRepoRef | null;
  readonly environments: ReadonlyArray<MtalkPublishedEnvironment>;
  readonly lastSyncedAt: string | null;
}

export function GitHubFleetSection(props: {
  readonly onConnectPairingUrl: (
    pairingUrl: string,
    expectedEnvironmentId?: MtalkPublishedEnvironment["environmentId"],
  ) => Promise<{ readonly ok: boolean; readonly error: string | null }>;
}) {
  const gt = useGT();
  const [clientId, setClientId] = useState("");
  const [profile, setProfile] = useState<CachedMobileProfile | null>(null);
  const [tokens, setTokens] = useState<GitHubAuthTokens | null>(null);
  const [deviceAuth, setDeviceAuth] = useState<GitHubDeviceCodeResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [connectingEnvId, setConnectingEnvId] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);

  const completeSignIn = useCallback(
    async (activeClientId: string, nextTokens: GitHubAuthTokens) => {
      setBusy(true);
      setStatusError(null);
      try {
        await SecureStore.setItemAsync(STORAGE_KEY_TOKENS, JSON.stringify(nextTokens));
        setTokens(nextTokens);
        const user = await fetchGitHubUser(nextTokens.accessToken);
        const repos = await discoverInstalledConfigRepos(nextTokens.accessToken);
        const configRepo =
          repos.find((r) => r.repo.toLowerCase() === DEFAULT_MTALK_CONFIG_REPO_NAME) ??
          repos[0] ??
          null;
        const environments = configRepo
          ? await listPublishedEnvironmentsInRepo({
              accessToken: nextTokens.accessToken,
              owner: configRepo.owner,
              repo: configRepo.repo,
            })
          : [];
        const nextProfile: CachedMobileProfile = {
          githubClientId: activeClientId,
          ownerLogin: user.login,
          configRepo,
          environments,
          lastSyncedAt: new Date().toISOString(),
        };
        await SecureStore.setItemAsync(STORAGE_KEY_PROFILE, JSON.stringify(nextProfile));
        setProfile(nextProfile);
        if (!configRepo) {
          setStatusError(
            gt`No ${{ repo: DEFAULT_MTALK_CONFIG_REPO_NAME }} repository installed for this GitHub App yet.`,
          );
        }
      } catch (err) {
        setStatusError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [gt],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads cached GitHub profile & tokens from SecureStore on mount
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      SecureStore.getItemAsync(STORAGE_KEY_PROFILE),
      SecureStore.getItemAsync(STORAGE_KEY_TOKENS),
    ])
      .then(([rawProfile, rawTokens]) => {
        if (cancelled) return;
        if (rawProfile) {
          const parsed = JSON.parse(rawProfile) as CachedMobileProfile;
          setProfile(parsed);
          setClientId(parsed.githubClientId);
        }
        if (rawTokens) {
          setTokens(JSON.parse(rawTokens) as GitHubAuthTokens);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls GitHub App Device Flow while authorization is pending
  useEffect(() => {
    if (!deviceAuth || !clientId.trim()) return;
    let cancelled = false;
    const timer = setInterval(
      () => {
        void pollGitHubDeviceFlow({
          clientId: clientId.trim(),
          deviceCode: deviceAuth.deviceCode,
        })
          .then(async (res) => {
            if (cancelled) return;
            if (res.status === "authorized") {
              setDeviceAuth(null);
              await completeSignIn(clientId.trim(), res.tokens);
            } else if (res.status === "expired" || res.status === "denied") {
              setDeviceAuth(null);
              setStatusError(
                res.status === "expired"
                  ? gt`GitHub sign-in expired.`
                  : gt`GitHub sign-in was denied.`,
              );
            }
          })
          .catch((err) => {
            if (!cancelled) setStatusError(err instanceof Error ? err.message : String(err));
          });
      },
      Math.max(5, deviceAuth.interval) * 1000,
    );
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [deviceAuth, clientId, completeSignIn, gt]);

  const ensureFreshAccessToken = async (
    currentClientId: string,
    currentTokens: GitHubAuthTokens,
  ): Promise<GitHubAuthTokens> => {
    const needsRefresh =
      currentTokens.expiresAtEpochMs !== null &&
      currentTokens.expiresAtEpochMs - Date.now() < TOKEN_REFRESH_MARGIN_MS;
    if (!needsRefresh || !currentTokens.refreshToken) return currentTokens;
    const refreshed = await refreshGitHubDeviceTokens({
      clientId: currentClientId,
      refreshToken: currentTokens.refreshToken,
    });
    await SecureStore.setItemAsync(STORAGE_KEY_TOKENS, JSON.stringify(refreshed));
    setTokens(refreshed);
    return refreshed;
  };

  const handleStartSignIn = async () => {
    if (!clientId.trim()) return;
    setBusy(true);
    setStatusError(null);
    try {
      const started = await startGitHubDeviceFlow(clientId.trim());
      setDeviceAuth(started);
      await Linking.openURL(started.verificationUri);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshFleet = async () => {
    if (!profile || !tokens) return;
    setBusy(true);
    setStatusError(null);
    try {
      const fresh = await ensureFreshAccessToken(profile.githubClientId, tokens);
      await completeSignIn(profile.githubClientId, fresh);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    await Promise.all([
      SecureStore.deleteItemAsync(STORAGE_KEY_TOKENS),
      SecureStore.deleteItemAsync(STORAGE_KEY_PROFILE),
    ]).catch(() => {});
    setTokens(null);
    setProfile(null);
    setDeviceAuth(null);
    setStatusError(null);
  };

  const handleConnectEnvironment = async (env: MtalkPublishedEnvironment) => {
    if (!profile || !tokens) return;
    const ordered = sortPublishedEndpoints(env.endpoints);
    if (ordered.length === 0) {
      setStatusError(gt`No endpoints published for ${{ label: env.label }}.`);
      return;
    }
    setConnectingEnvId(env.environmentId);
    setStatusError(null);
    try {
      const fresh = await ensureFreshAccessToken(profile.githubClientId, tokens);
      let connectedAny = false;
      let lastErr: string | null = null;
      for (const endpoint of ordered) {
        try {
          const exchanged = await exchangeGitHubTokenForRemotePairing({
            targetBaseUrl: endpoint.url,
            githubAccessToken: fresh.accessToken,
            clientLabel: gt`mTalk Mobile`,
          });
          const pairingUrl = buildPairingUrl(endpoint.url, exchanged.pairingCode);
          const outcome = await props.onConnectPairingUrl(pairingUrl, env.environmentId);
          if (outcome.ok) {
            connectedAny = true;
          } else if (outcome.error) {
            lastErr = outcome.error;
          }
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
        }
      }
      if (!connectedAny) {
        setStatusError(lastErr ?? gt`Could not reach ${{ label: env.label }}.`);
      }
    } finally {
      setConnectingEnvId(null);
    }
  };

  return (
    <View collapsable={false} className="gap-2">
      <Text className="px-4 text-sm font-t3-medium text-foreground-muted">
        <T>
          GitHub Fleet (<Var>{DEFAULT_MTALK_CONFIG_REPO_NAME}</Var>)
        </T>
      </Text>
      <View collapsable={false} className="gap-3 rounded-[26px] bg-grouped-card p-4">
        {!profile ? (
          <>
            <Text className="text-xs leading-normal text-foreground-muted">
              <T>
                Sign in with your GitHub App to discover and connect all machines from your private{" "}
                <Var>{DEFAULT_MTALK_CONFIG_REPO_NAME}</Var> repo.
              </T>
            </Text>
            <AppTextInput
              value={clientId}
              onChangeText={setClientId}
              placeholder={gt`GitHub App Client ID (Iv23...)`}
              autoCapitalize="none"
              autoCorrect={false}
              className="rounded-xl border border-border-subtle px-3 py-2.5 text-sm text-foreground"
            />
            {deviceAuth ? (
              <View className="gap-1 rounded-xl bg-subtle p-3">
                <Text className="text-xs text-foreground-muted">
                  <T>Enter this code in GitHub to authorize:</T>
                </Text>
                <Text className="font-mono text-lg font-t3-bold text-foreground">
                  {deviceAuth.userCode}
                </Text>
                <Pressable onPress={() => void Linking.openURL(deviceAuth.verificationUri)}>
                  <Text className="text-xs text-accent underline">
                    <T>
                      Open <Var>{deviceAuth.verificationUri}</Var>
                    </T>
                  </Text>
                </Pressable>
              </View>
            ) : (
              <View className="flex-row flex-wrap items-center gap-3">
                <Pressable
                  disabled={busy || !clientId.trim()}
                  onPress={() => void handleStartSignIn()}
                  className="rounded-full bg-foreground px-4 py-2"
                >
                  <Text className="text-xs font-t3-semibold text-background">
                    {busy ? gt`Starting…` : gt`Sign in with GitHub`}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() =>
                    void Linking.openURL(buildCreateConfigRepoUrl(DEFAULT_MTALK_CONFIG_REPO_NAME))
                  }
                >
                  <Text className="text-xs text-foreground-muted underline">
                    <T>
                      Create <Var>{DEFAULT_MTALK_CONFIG_REPO_NAME}</Var> repo
                    </T>
                  </Text>
                </Pressable>
              </View>
            )}
          </>
        ) : (
          <>
            <View className="flex-row items-center justify-between gap-2">
              <View className="flex-1">
                <Text className="text-sm font-t3-semibold text-foreground">
                  @{profile.ownerLogin}
                </Text>
                <Text className="text-xs text-foreground-muted">
                  {profile.configRepo?.fullName ?? gt`No config repo installed`}
                </Text>
              </View>
              <View className="flex-row items-center gap-3">
                <Pressable disabled={busy} onPress={() => void handleRefreshFleet()}>
                  <Text className="text-xs font-t3-medium text-accent">
                    {busy ? gt`Syncing…` : gt`Sync`}
                  </Text>
                </Pressable>
                <Pressable onPress={() => void handleSignOut()}>
                  <Text className="text-xs text-foreground-muted">
                    <T>Sign out</T>
                  </Text>
                </Pressable>
              </View>
            </View>

            {profile.environments.length === 0 ? (
              <Text className="text-xs text-foreground-muted">
                <T>No fleet machines published yet. Sign in on a Mac to publish its endpoints.</T>
              </Text>
            ) : (
              <View className="gap-2">
                {profile.environments.map((env) => (
                  <View
                    key={env.environmentId}
                    className="flex-row items-center justify-between gap-2 rounded-2xl bg-subtle px-3 py-2.5"
                  >
                    <View className="flex-1">
                      <Text className="text-sm font-t3-medium text-foreground">{env.label}</Text>
                      <Text numberOfLines={1} className="text-xs text-foreground-muted">
                        {env.endpoints.map((ep) => ep.kind).join(" · ") || gt`No endpoints`}
                      </Text>
                    </View>
                    <Pressable
                      disabled={connectingEnvId === env.environmentId}
                      onPress={() => void handleConnectEnvironment(env)}
                      className="rounded-full bg-foreground px-3.5 py-1.5"
                    >
                      <Text className="text-xs font-t3-semibold text-background">
                        {connectingEnvId === env.environmentId ? gt`Connecting…` : gt`Connect`}
                      </Text>
                    </Pressable>
                  </View>
                ))}
              </View>
            )}
          </>
        )}

        {statusError ? <Text className="text-xs text-danger-foreground">{statusError}</Text> : null}
      </View>
    </View>
  );
}
