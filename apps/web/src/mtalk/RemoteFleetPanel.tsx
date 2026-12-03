import type {
  MtalkProfileStartDeviceAuthResult,
  MtalkProfileStatus,
  MtalkPublishedEnvironment,
  MtalkTunnelStatus,
} from "@t3tools/contracts";
import { sortPublishedEndpoints } from "@t3tools/client-runtime/mtalk/remote";
import {
  buildCreateConfigRepoUrl,
  buildGitHubAppInstallUrl,
  DEFAULT_MTALK_CONFIG_REPO_NAME,
} from "@t3tools/shared/mtalk/githubApp";
import { T, useGT, Var } from "gt-react";
import {
  CloudIcon,
  ExternalLinkIcon,
  GithubIcon,
  Link2Icon,
  LogOutIcon,
  RefreshCwIcon,
  UnplugIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { toastManager } from "../components/ui/toast";
import { connectPairing as connectPairingAtom } from "../connection/onboarding";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { peerLinkEnvironment } from "../state/peerLinks";
import { useAtomCommand } from "../state/use-atom-command";
import { mtalkRemoteEnvironment } from "./remoteState";

function formatSyncTime(iso: string | null, neverLabel: string): string {
  if (!iso) return neverLabel;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

export function RemoteFleetPanel() {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments: connectedEnvironments } = useEnvironments();

  const fetchTunnelStatus = useAtomCommand(mtalkRemoteEnvironment.tunnelStatusCommand, {
    reportFailure: false,
  });
  const configureTunnel = useAtomCommand(mtalkRemoteEnvironment.tunnelConfigure, {
    reportFailure: false,
  });
  const disconnectTunnel = useAtomCommand(mtalkRemoteEnvironment.tunnelDisconnect, {
    reportFailure: false,
  });

  const fetchProfileStatus = useAtomCommand(mtalkRemoteEnvironment.profileStatusCommand, {
    reportFailure: false,
  });
  const startDeviceAuth = useAtomCommand(mtalkRemoteEnvironment.profileStartDeviceAuth, {
    reportFailure: false,
  });
  const pollDeviceAuth = useAtomCommand(mtalkRemoteEnvironment.profilePollDeviceAuth, {
    reportFailure: false,
  });
  const configureProfile = useAtomCommand(mtalkRemoteEnvironment.profileConfigure, {
    reportFailure: false,
  });
  const syncProfileNow = useAtomCommand(mtalkRemoteEnvironment.profileSyncNow, {
    reportFailure: false,
  });
  const signOutProfile = useAtomCommand(mtalkRemoteEnvironment.profileSignOut, {
    reportFailure: false,
  });
  const mintRemotePairing = useAtomCommand(mtalkRemoteEnvironment.profileMintRemotePairing, {
    reportFailure: false,
  });
  const linkPeerEnvironment = useAtomCommand(peerLinkEnvironment.link, { reportFailure: false });
  const connectPairing = useAtomCommand(connectPairingAtom, { reportFailure: false });

  const [tunnel, setTunnel] = useState<MtalkTunnelStatus | null>(null);
  const [profile, setProfile] = useState<MtalkProfileStatus | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const [tunnelMode, setTunnelMode] = useState<"cloudflare_api" | "manual_token">("cloudflare_api");
  const [cfApiToken, setCfApiToken] = useState("");
  const [cfDomain, setCfDomain] = useState("");
  const [cfSlug, setCfSlug] = useState("");
  const [manualHostname, setManualHostname] = useState("");
  const [manualToken, setManualToken] = useState("");
  const [tunnelBusy, setTunnelBusy] = useState(false);

  const [githubClientId, setGithubClientId] = useState("");
  const [githubAppSlug, setGithubAppSlug] = useState("");
  const [deviceAuth, setDeviceAuth] = useState<MtalkProfileStartDeviceAuthResult | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [connectingEnvId, setConnectingEnvId] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads Cloudflare Tunnel and GitHub fleet profile status over RPC on mount and after mutations
  useEffect(() => {
    if (!primaryEnvironmentId || refreshTick < 0) return;
    let cancelled = false;
    void Promise.all([
      fetchTunnelStatus({ environmentId: primaryEnvironmentId, input: {} }),
      fetchProfileStatus({ environmentId: primaryEnvironmentId, input: {} }),
    ])
      .then(([t, p]) => {
        if (cancelled) return;
        if (t._tag === "Success") setTunnel(t.value);
        if (p._tag === "Success") {
          setProfile(p.value);
          setGithubClientId((prev) => prev || p.value.githubClientId || "");
          setGithubAppSlug((prev) => prev || p.value.githubAppSlug || "");
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [primaryEnvironmentId, fetchTunnelStatus, fetchProfileStatus, refreshTick]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls GitHub Device Flow authorization while an active device code is pending
  useEffect(() => {
    if (!primaryEnvironmentId || !deviceAuth) return;
    let cancelled = false;
    const intervalMs = Math.max(5, deviceAuth.interval) * 1000;
    const timer = window.setInterval(() => {
      void pollDeviceAuth({
        environmentId: primaryEnvironmentId,
        input: {
          deviceCode: deviceAuth.deviceCode,
          ...(githubClientId.trim() ? { githubClientId: githubClientId.trim() } : {}),
        },
      }).then((res) => {
        if (cancelled || res._tag === "Failure") return;
        if (res.value.status === "authorized") {
          setDeviceAuth(null);
          if (res.value.profile) setProfile(res.value.profile);
          toastManager.add({ type: "success", title: gt`Signed in with GitHub` });
          setRefreshTick((tick) => tick + 1);
        } else if (res.value.status === "expired" || res.value.status === "denied") {
          setDeviceAuth(null);
          toastManager.add({
            type: "error",
            title:
              res.value.status === "expired"
                ? gt`GitHub sign-in expired`
                : gt`GitHub sign-in denied`,
          });
        }
      });
    }, intervalMs);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [primaryEnvironmentId, deviceAuth, githubClientId, pollDeviceAuth, gt]);

  if (!primaryEnvironmentId) return null;

  const connectedIdSet = new Set(connectedEnvironments.map((e) => e.environmentId));
  const remoteDiscovered = (profile?.environments ?? []).filter(
    (env) => env.environmentId !== profile?.localEnvironmentId,
  );

  const handleConfigureTunnel = async () => {
    setTunnelBusy(true);
    try {
      const input =
        tunnelMode === "cloudflare_api"
          ? {
              mode: "cloudflare_api" as const,
              apiToken: cfApiToken.trim(),
              domain: cfDomain.trim(),
              slug: cfSlug.trim(),
            }
          : {
              mode: "manual_token" as const,
              hostname: manualHostname.trim(),
              tunnelToken: manualToken.trim(),
            };
      const res = await configureTunnel({ environmentId: primaryEnvironmentId, input });
      if (res._tag === "Failure") {
        throw new Error(String(res.cause));
      }
      setTunnel(res.value);
      setCfApiToken("");
      setManualToken("");
      toastManager.add({
        type: "success",
        title: gt`Cloudflare Tunnel configured`,
        description: res.value.publicUrl ?? undefined,
      });
      setRefreshTick((t) => t + 1);
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Cloudflare Tunnel setup failed`,
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTunnelBusy(false);
    }
  };

  const handleDisconnectTunnel = async () => {
    setTunnelBusy(true);
    try {
      const res = await disconnectTunnel({ environmentId: primaryEnvironmentId, input: {} });
      if (res._tag === "Success") {
        setTunnel(res.value);
        toastManager.add({ type: "success", title: gt`Cloudflare Tunnel disconnected` });
      }
    } finally {
      setTunnelBusy(false);
    }
  };

  const handleStartGitHubSignIn = async () => {
    setAuthBusy(true);
    try {
      const res = await startDeviceAuth({
        environmentId: primaryEnvironmentId,
        input: {
          ...(githubClientId.trim() ? { githubClientId: githubClientId.trim() } : {}),
          ...(githubAppSlug.trim() ? { githubAppSlug: githubAppSlug.trim() } : {}),
        },
      });
      if (res._tag === "Failure") {
        throw new Error(String(res.cause));
      }
      setDeviceAuth(res.value);
      window.open(res.value.verificationUri, "_blank", "noopener,noreferrer");
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Could not start GitHub sign-in`,
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSyncNow = async () => {
    setSyncBusy(true);
    try {
      const res = await syncProfileNow({ environmentId: primaryEnvironmentId, input: {} });
      if (res._tag === "Success") {
        setProfile(res.value);
        toastManager.add({
          type: "success",
          title: gt`Synced GitHub fleet config`,
          description: gt`${{ count: res.value.environments.length }} environment(s) in config repo`,
        });
      }
    } finally {
      setSyncBusy(false);
    }
  };

  const handleSignOut = async () => {
    setAuthBusy(true);
    try {
      const res = await signOutProfile({ environmentId: primaryEnvironmentId, input: {} });
      if (res._tag === "Success") {
        setProfile(res.value);
        setDeviceAuth(null);
        toastManager.add({ type: "success", title: gt`Signed out of GitHub fleet profile` });
      }
    } finally {
      setAuthBusy(false);
    }
  };

  const handleConnectDiscovered = async (env: MtalkPublishedEnvironment) => {
    const ordered = sortPublishedEndpoints(env.endpoints);
    if (ordered.length === 0) {
      toastManager.add({
        type: "error",
        title: gt`No reachable endpoints published for ${{ label: env.label }}`,
      });
      return;
    }
    setConnectingEnvId(env.environmentId);
    let connectedRoutes = 0;
    let peerLinked = false;
    let lastError: string | null = null;
    try {
      for (const endpoint of ordered) {
        const minted = await mintRemotePairing({
          environmentId: primaryEnvironmentId,
          input: {
            targetBaseUrl: endpoint.url,
            expectedEnvironmentId: env.environmentId,
            clientLabel: gt`mTalk Desktop`,
          },
        });
        if (minted._tag === "Failure") {
          lastError = String(minted.cause);
          continue;
        }
        const paired = await connectPairing({
          host: endpoint.url,
          pairingCode: minted.value.pairingCode,
          expectedEnvironmentId: env.environmentId,
        });
        if (paired._tag === "Success") {
          connectedRoutes += 1;
        } else {
          lastError = String(paired.cause);
        }
      }

      // Unlock cross-Mac Fleet search, Repo Catalog, and delegation automatically via Peer Link.
      if (connectedRoutes > 0) {
        for (const endpoint of ordered) {
          const mintedPeer = await mintRemotePairing({
            environmentId: primaryEnvironmentId,
            input: {
              targetBaseUrl: endpoint.url,
              expectedEnvironmentId: env.environmentId,
              clientLabel: gt`mTalk Fleet Peer`,
              purpose: "peer-link",
            },
          });
          if (mintedPeer._tag === "Failure") continue;
          const alternates = ordered.map((e) => e.url).filter((u) => u !== endpoint.url);
          const linked = await linkPeerEnvironment({
            environmentId: primaryEnvironmentId,
            input: {
              url: endpoint.url,
              ...(alternates.length > 0 ? { alternateUrls: alternates } : {}),
              pairingCode: mintedPeer.value.pairingCode,
              access: "full-access",
              expectedEnvironmentId: env.environmentId,
              expectedLabel: env.label,
            },
          });
          if (linked._tag === "Success") {
            peerLinked = true;
            break;
          }
        }
      }

      if (connectedRoutes > 0) {
        toastManager.add({
          type: "success",
          title: gt`Connected to ${{ label: env.label }}`,
          description: peerLinked
            ? gt`Registered ${{ count: connectedRoutes }} route(s) and linked for Fleet search & delegation.`
            : gt`Registered ${{ count: connectedRoutes }} route(s).`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Could not reach ${{ label: env.label }}`,
          description: lastError ?? gt`None of its published endpoints answered.`,
        });
      }
    } finally {
      setConnectingEnvId(null);
    }
  };

  const handleConnectAllDiscovered = async () => {
    for (const env of remoteDiscovered) {
      await handleConnectDiscovered(env);
    }
  };

  return (
    <div className="mx-auto mt-6 w-full max-w-4xl space-y-6 px-4 pb-6">
      <section className="space-y-4 rounded-xl border border-border bg-card/60 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CloudIcon className="size-4 text-muted-foreground" />
            <div>
              <h3 className="text-sm font-medium text-foreground">
                <T>Personal Cloudflare Tunnel</T>
              </h3>
              <p className="text-xs text-muted-foreground">
                <T>
                  Expose this machine on your own domain (`mtalk-&lt;slug&gt;.&lt;domain&gt;`) for
                  free Universal SSL across mixed networks and VPN-off iOS.
                </T>
              </p>
            </div>
          </div>
          {tunnel?.configured ? (
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={tunnelBusy}
              onClick={() => void handleDisconnectTunnel()}
            >
              <UnplugIcon className="size-3.5" />
              <T>Disconnect</T>
            </Button>
          ) : null}
        </div>

        {tunnel?.configured ? (
          <div className="space-y-1 rounded-lg border border-border/70 bg-background/60 px-3 py-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono font-medium text-foreground">{tunnel.publicUrl}</span>
              <span className="rounded-full bg-muted px-2 py-0.5 text-2xs font-medium capitalize text-foreground">
                {tunnel.phase}
                {tunnel.readyConnections ? ` · ${tunnel.readyConnections}` : ""}
              </span>
            </div>
            {tunnel.lastError ? <p className="text-destructive">{tunnel.lastError}</p> : null}
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <Button
                size="xs"
                variant={tunnelMode === "cloudflare_api" ? "default" : "outline"}
                onClick={() => setTunnelMode("cloudflare_api")}
              >
                <T>Auto-provision via Cloudflare API</T>
              </Button>
              <Button
                size="xs"
                variant={tunnelMode === "manual_token" ? "default" : "outline"}
                onClick={() => setTunnelMode("manual_token")}
              >
                <T>Paste existing Tunnel Token</T>
              </Button>
            </div>

            {tunnelMode === "cloudflare_api" ? (
              <div className="grid gap-2.5 sm:grid-cols-3">
                <Input
                  type="password"
                  value={cfApiToken}
                  onChange={(e) => setCfApiToken(e.target.value)}
                  placeholder={gt`Cloudflare API token`}
                  disabled={tunnelBusy}
                />
                <Input
                  value={cfDomain}
                  onChange={(e) => setCfDomain(e.target.value)}
                  placeholder={gt`Base domain (e.g. example.com)`}
                  disabled={tunnelBusy}
                />
                <Input
                  value={cfSlug}
                  onChange={(e) => setCfSlug(e.target.value)}
                  placeholder={gt`Machine slug (e.g. studio)`}
                  disabled={tunnelBusy}
                />
              </div>
            ) : (
              <div className="grid gap-2.5 sm:grid-cols-2">
                <Input
                  value={manualHostname}
                  onChange={(e) => setManualHostname(e.target.value)}
                  placeholder={gt`Hostname (e.g. mtalk-studio.example.com)`}
                  disabled={tunnelBusy}
                />
                <Input
                  type="password"
                  value={manualToken}
                  onChange={(e) => setManualToken(e.target.value)}
                  placeholder={gt`Cloudflare Tunnel connector token`}
                  disabled={tunnelBusy}
                />
              </div>
            )}

            <Button
              size="xs"
              variant="outline"
              disabled={
                tunnelBusy ||
                (tunnelMode === "cloudflare_api"
                  ? !cfApiToken.trim() || !cfDomain.trim() || !cfSlug.trim()
                  : !manualHostname.trim() || !manualToken.trim())
              }
              onClick={() => void handleConfigureTunnel()}
            >
              {tunnelBusy ? gt`Configuring…` : gt`Enable Cloudflare Tunnel`}
            </Button>
          </div>
        )}
      </section>

      <section className="space-y-4 rounded-xl border border-border bg-card/60 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <GithubIcon className="size-4 text-muted-foreground" />
            <div>
              <h3 className="text-sm font-medium text-foreground">
                <T>
                  GitHub Fleet Profile (<Var>{DEFAULT_MTALK_CONFIG_REPO_NAME}</Var>)
                </T>
              </h3>
              <p className="text-xs text-muted-foreground">
                <T>
                  Sign in with your GitHub App (scoped strictly to your private config repo) to sync
                  endpoints and connect your fleet automatically.
                </T>
              </p>
            </div>
          </div>
          {profile?.signedIn ? (
            <div className="flex items-center gap-2">
              {remoteDiscovered.length > 0 ? (
                <Button
                  size="xs"
                  variant="default"
                  disabled={connectingEnvId !== null}
                  onClick={() => void handleConnectAllDiscovered()}
                >
                  <Link2Icon className="size-3.5" />
                  <T>Connect all</T>
                </Button>
              ) : null}
              <Button
                size="xs"
                variant="outline"
                disabled={syncBusy}
                onClick={() => void handleSyncNow()}
              >
                <RefreshCwIcon className="size-3.5" />
                {syncBusy ? gt`Syncing…` : gt`Sync now`}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={authBusy}
                onClick={() => void handleSignOut()}
              >
                <LogOutIcon className="size-3.5" />
                <T>Sign out</T>
              </Button>
            </div>
          ) : null}
        </div>

        {!profile?.signedIn ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <a
                href={buildCreateConfigRepoUrl(DEFAULT_MTALK_CONFIG_REPO_NAME)}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-primary hover:underline"
              >
                <T>
                  1. Create private <Var>{DEFAULT_MTALK_CONFIG_REPO_NAME}</Var> repo
                </T>
                <ExternalLinkIcon className="size-3" />
              </a>
              {githubAppSlug.trim() ? (
                <a
                  href={buildGitHubAppInstallUrl(githubAppSlug.trim())}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  <T>
                    2. Install GitHub App on <Var>{DEFAULT_MTALK_CONFIG_REPO_NAME}</Var>
                  </T>
                  <ExternalLinkIcon className="size-3" />
                </a>
              ) : null}
            </div>

            <div className="grid gap-2.5 sm:grid-cols-2">
              <Input
                value={githubClientId}
                onChange={(e) => setGithubClientId(e.target.value)}
                placeholder={gt`GitHub App Client ID (Iv23...)`}
                disabled={authBusy || deviceAuth !== null}
              />
              <Input
                value={githubAppSlug}
                onChange={(e) => setGithubAppSlug(e.target.value)}
                placeholder={gt`GitHub App slug (optional)`}
                disabled={authBusy || deviceAuth !== null}
              />
            </div>

            {deviceAuth ? (
              <div className="space-y-2 rounded-lg border border-primary/40 bg-primary/5 p-3 text-xs">
                <p className="text-foreground">
                  <T>
                    Enter code{" "}
                    <strong className="font-mono text-sm">
                      <Var>{deviceAuth.userCode}</Var>
                    </strong>{" "}
                    at{" "}
                    <a
                      href={deviceAuth.verificationUri}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline"
                    >
                      <Var>{deviceAuth.verificationUri}</Var>
                    </a>
                  </T>
                </p>
                <p className="text-muted-foreground">
                  <T>Waiting for GitHub authorization…</T>
                </p>
              </div>
            ) : (
              <Button
                size="xs"
                variant="outline"
                disabled={authBusy || !githubClientId.trim()}
                onClick={() => void handleStartGitHubSignIn()}
              >
                <GithubIcon className="size-3.5" />
                {authBusy ? gt`Starting…` : gt`Sign in with GitHub`}
              </Button>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/60 px-3 py-2 text-xs">
              <div className="space-y-0.5">
                <div className="font-medium text-foreground">
                  @{profile.ownerLogin} ·{" "}
                  {profile.configRepo ? (
                    <a
                      href={profile.configRepo.htmlUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline"
                    >
                      {profile.configRepo.fullName}
                    </a>
                  ) : (
                    <span className="text-destructive">
                      <T>No config repo installed</T>
                    </span>
                  )}
                </div>
                <div className="text-muted-foreground">
                  <T>
                    Last synced: <Var>{formatSyncTime(profile.lastSyncedAt, gt`never`)}</Var>
                  </T>
                </div>
              </div>
              {profile.availableRepos.length > 1 ? (
                <select
                  className="rounded-md border border-border bg-background px-2 py-1 text-xs"
                  value={profile.configRepo?.fullName ?? ""}
                  onChange={(e) => {
                    const nextFullName = e.target.value;
                    if (!nextFullName) return;
                    void configureProfile({
                      environmentId: primaryEnvironmentId,
                      input: { configRepoFullName: nextFullName },
                    }).then((res) => {
                      if (res._tag === "Success") setProfile(res.value);
                    });
                  }}
                >
                  {profile.availableRepos.map((repo) => (
                    <option key={repo.fullName} value={repo.fullName}>
                      {repo.fullName}
                    </option>
                  ))}
                </select>
              ) : null}
            </div>

            {profile.lastSyncError ? (
              <p className="text-xs text-destructive">{profile.lastSyncError}</p>
            ) : null}

            {remoteDiscovered.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>
                  No other machines published in your config repo yet. Sign in on another Mac to see
                  it appear here automatically.
                </T>
              </p>
            ) : (
              <div className="space-y-2">
                {remoteDiscovered.map((env) => {
                  const alreadyConnected = connectedIdSet.has(env.environmentId);
                  return (
                    <div
                      key={env.environmentId}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/40 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="font-medium text-foreground">{env.label}</div>
                        <div className="truncate text-muted-foreground">
                          {env.endpoints.map((ep) => `${ep.kind}: ${ep.url}`).join(" · ") ||
                            gt`No endpoints published`}
                        </div>
                      </div>
                      <Button
                        size="xs"
                        variant={alreadyConnected ? "ghost" : "outline"}
                        disabled={connectingEnvId === env.environmentId}
                        onClick={() => void handleConnectDiscovered(env)}
                      >
                        <Link2Icon className="size-3.5" />
                        {connectingEnvId === env.environmentId
                          ? gt`Connecting…`
                          : alreadyConnected
                            ? gt`Refresh routes`
                            : gt`Connect`}
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
