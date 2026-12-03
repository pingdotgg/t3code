import type {
  EnvironmentId,
  MtalkProfileStartDeviceAuthResult,
  MtalkProfileStatus,
  MtalkPublishedEnvironment,
  MtalkTunnelStatus,
  MtalkUpdateCheckResult,
} from "@t3tools/contracts";
import { sortPublishedEndpoints } from "@t3tools/client-runtime/mtalk/remote";
import {
  buildCreateConfigRepoUrl,
  buildGitHubAppInstallUrl,
  DEFAULT_MTALK_CONFIG_REPO_NAME,
} from "@t3tools/shared/mtalk/githubApp";
import { T, useGT, Var } from "gt-react";
import {
  ArrowDownToLineIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloudIcon,
  CopyIcon,
  ExternalLinkIcon,
  GithubIcon,
  Link2Icon,
  LogOutIcon,
  RefreshCwIcon,
  Settings2Icon,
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

const CLOUDFLARE_TOKENS_URL = "https://dash.cloudflare.com/profile/api-tokens";

function formatSyncTime(iso: string | null, neverLabel: string): string {
  if (!iso) return neverLabel;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function inferDomainFromFleet(
  environments: ReadonlyArray<MtalkPublishedEnvironment>,
  currentHostname: string | null,
): string {
  const candidates: Array<string> = [];
  if (currentHostname) candidates.push(currentHostname);
  for (const env of environments) {
    for (const ep of env.endpoints) {
      if (ep.kind !== "cloudflare") continue;
      try {
        candidates.push(new URL(ep.url).hostname);
      } catch {
        // Ignore malformed URL.
      }
    }
  }
  for (const host of candidates) {
    const clean = host.trim().toLowerCase();
    const firstDot = clean.indexOf(".");
    if (firstDot > 0) {
      const rest = clean.slice(firstDot + 1);
      if (rest.includes(".")) return rest;
    }
  }
  return "";
}

function previewTunnelHostname(domain: string, slug: string): string | null {
  const cleanDomain = domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/^\.+|\.+$/g, "");
  const cleanSlug = slug
    .trim()
    .toLowerCase()
    .replace(/^mtalk-/, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleanDomain || !cleanDomain.includes(".") || !cleanSlug) return null;
  return `mtalk-${cleanSlug}.${cleanDomain}`;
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
  const checkUpdate = useAtomCommand(mtalkRemoteEnvironment.updateCheck, {
    reportFailure: false,
  });
  const applyUpdate = useAtomCommand(mtalkRemoteEnvironment.updateApply, {
    reportFailure: false,
  });
  const linkPeerEnvironment = useAtomCommand(peerLinkEnvironment.link, { reportFailure: false });
  const connectPairing = useAtomCommand(connectPairingAtom, { reportFailure: false });

  const [tunnel, setTunnel] = useState<MtalkTunnelStatus | null>(null);
  const [profile, setProfile] = useState<MtalkProfileStatus | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  // Update check state keyed by environmentId (includes primaryEnvironmentId).
  const [updateChecks, setUpdateChecks] = useState<Record<string, MtalkUpdateCheckResult>>({});
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updatingEnvId, setUpdatingEnvId] = useState<string | null>(null);

  // Guided setup form state
  const [showSetupEditor, setShowSetupEditor] = useState(false);
  const [showCustomGithubApp, setShowCustomGithubApp] = useState(false);
  const [tunnelSetupMode, setTunnelSetupMode] = useState<"auto" | "api" | "manual">("auto");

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
  const [connectingAll, setConnectingAll] = useState(false);

  const runUpdateCheckForEnv = async (environmentId: EnvironmentId) => {
    const res = await checkUpdate({ environmentId, input: {} });
    if (res._tag === "Success") {
      setUpdateChecks((prev) => ({ ...prev, [environmentId]: res.value }));
      return res.value;
    }
    return null;
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads tunnel, profile, and local build update status over RPC on mount and after mutations
  useEffect(() => {
    if (!primaryEnvironmentId || refreshTick < 0) return;
    let cancelled = false;
    void Promise.all([
      fetchTunnelStatus({ environmentId: primaryEnvironmentId, input: {} }),
      fetchProfileStatus({ environmentId: primaryEnvironmentId, input: {} }),
      checkUpdate({ environmentId: primaryEnvironmentId, input: {} }),
    ])
      .then(([t, p, u]) => {
        if (cancelled) return;
        const nextTunnel = t._tag === "Success" ? t.value : null;
        const nextProfile = p._tag === "Success" ? p.value : null;
        if (nextTunnel) {
          setTunnel(nextTunnel);
          if (nextTunnel.suggestedSlug) {
            setCfSlug((prev) => prev || nextTunnel.suggestedSlug || "");
          }
          if (nextTunnel.detectedDomain) {
            setCfDomain((prev) => prev || nextTunnel.detectedDomain || "");
          }
        }
        if (nextProfile) {
          setProfile(nextProfile);
          setGithubClientId((prev) => prev || nextProfile.githubClientId || "");
          setGithubAppSlug((prev) => prev || nextProfile.githubAppSlug || "");
        }
        const inferred = inferDomainFromFleet(
          nextProfile?.environments ?? [],
          nextTunnel?.hostname ?? null,
        );
        if (inferred) {
          setCfDomain((prev) => prev || inferred);
        }
        if (u._tag === "Success") {
          setUpdateChecks((prev) => ({ ...prev, [primaryEnvironmentId]: u.value }));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [primaryEnvironmentId, fetchTunnelStatus, fetchProfileStatus, checkUpdate, refreshTick]);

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
  const localUpdate = updateChecks[primaryEnvironmentId] ?? null;

  const step1Done = Boolean(profile?.signedIn && profile?.configRepo);
  const step2Done = Boolean(tunnel?.configured && tunnel?.enabled);
  const allSetupDone = step1Done && step2Done;
  const hasBakedClientId = Boolean(profile?.githubClientId?.trim());
  const previewHostname = previewTunnelHostname(cfDomain, cfSlug);

  const handleCheckAllUpdates = async () => {
    setCheckingUpdates(true);
    try {
      const targetIds = Array.from(
        new Set<EnvironmentId>([
          primaryEnvironmentId,
          ...connectedEnvironments.map((e) => e.environmentId),
        ]),
      );
      const results = await Promise.all(targetIds.map((id) => runUpdateCheckForEnv(id)));
      const availableCount = results.filter((r) => r?.updateAvailable).length;
      toastManager.add({
        type: "success",
        title:
          availableCount > 0
            ? gt`Update available on ${{ count: availableCount }} Mac(s)`
            : gt`All checked Macs are up to date`,
      });
    } finally {
      setCheckingUpdates(false);
    }
  };

  const handleApplyUpdate = async (environmentId: EnvironmentId, label: string, tag?: string) => {
    setUpdatingEnvId(environmentId);
    try {
      const res = await applyUpdate({
        environmentId,
        input: tag ? { tag } : {},
      });
      if (res._tag === "Failure") {
        throw new Error(String(res.cause));
      }
      toastManager.add({
        type: "success",
        title: gt`Updating ${{ label }}`,
        description: res.value.message,
      });
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Update failed on ${{ label }}`,
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setUpdatingEnvId(null);
    }
  };

  const handleConfigureTunnel = async () => {
    setTunnelBusy(true);
    try {
      const input =
        tunnelSetupMode === "auto"
          ? {
              mode: "cloudflared_auto" as const,
              ...(cfSlug.trim() ? { slug: cfSlug.trim() } : {}),
              ...(cfDomain.trim() ? { domain: cfDomain.trim() } : {}),
            }
          : tunnelSetupMode === "api"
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
        title: gt`Remote access enabled`,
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
      const activeClientId = githubClientId.trim() || profile?.githubClientId?.trim() || "";
      const res = await startDeviceAuth({
        environmentId: primaryEnvironmentId,
        input: {
          ...(activeClientId ? { githubClientId: activeClientId } : {}),
          ...(githubAppSlug.trim() ? { githubAppSlug: githubAppSlug.trim() } : {}),
        },
      });
      if (res._tag === "Failure") {
        throw new Error(String(res.cause));
      }
      setDeviceAuth(res.value);
      void navigator.clipboard?.writeText(res.value.userCode).catch(() => {});
      window.open(res.value.verificationUri, "_blank", "noopener,noreferrer");
      toastManager.add({
        type: "success",
        title: gt`Code copied to clipboard`,
        description: res.value.userCode,
      });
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
          title: gt`Fleet synced with GitHub`,
          description: res.value.configRepo?.fullName ?? undefined,
        });
      } else {
        throw new Error(String(res.cause));
      }
    } catch (err) {
      toastManager.add({
        type: "error",
        title: gt`Sync failed`,
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSyncBusy(false);
    }
  };

  const handleSignOut = async () => {
    const res = await signOutProfile({ environmentId: primaryEnvironmentId, input: {} });
    if (res._tag === "Success") {
      setProfile(res.value);
      setDeviceAuth(null);
      toastManager.add({ type: "success", title: gt`Signed out of GitHub Fleet` });
    }
  };

  const handleSelectRepo = async (fullName: string) => {
    const res = await configureProfile({
      environmentId: primaryEnvironmentId,
      input: { configRepoFullName: fullName },
    });
    if (res._tag === "Success") {
      setProfile(res.value);
      toastManager.add({ type: "success", title: gt`Selected config repository` });
    }
  };

  const connectSingleDiscovered = async (
    env: MtalkPublishedEnvironment,
  ): Promise<{ readonly ok: boolean; readonly error: string | null }> => {
    const ordered = sortPublishedEndpoints(env.endpoints);
    let lastError: string | null = null;
    for (const ep of ordered) {
      const minted = await mintRemotePairing({
        environmentId: primaryEnvironmentId,
        input: {
          targetBaseUrl: ep.url,
          expectedEnvironmentId: env.environmentId,
          clientLabel: gt`mTalk Desktop`,
          purpose: "client",
        },
      });
      if (minted._tag === "Failure") {
        lastError = String(minted.cause);
        continue;
      }
      const pairingUrl = `${ep.url.replace(/\/+$/, "")}/pair#code=${encodeURIComponent(minted.value.pairingCode)}`;
      const connected = await connectPairing({
        pairingUrl,
        expectedEnvironmentId: env.environmentId,
      });
      if (connected._tag === "Failure") {
        lastError = String(connected.cause);
        continue;
      }
      const peerMinted = await mintRemotePairing({
        environmentId: primaryEnvironmentId,
        input: {
          targetBaseUrl: ep.url,
          expectedEnvironmentId: env.environmentId,
          clientLabel: gt`mTalk Peer Link`,
          purpose: "peer-link",
        },
      });
      if (peerMinted._tag === "Success") {
        const alternateUrls = ordered.filter((item) => item.url !== ep.url).map((item) => item.url);
        await linkPeerEnvironment({
          environmentId: primaryEnvironmentId,
          input: {
            url: ep.url,
            ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
            pairingCode: peerMinted.value.pairingCode,
            access: "full-access",
            expectedEnvironmentId: env.environmentId,
            expectedLabel: env.label,
          },
        });
      }
      return { ok: true, error: null };
    }
    return { ok: false, error: lastError };
  };

  const handleConnectDiscovered = async (env: MtalkPublishedEnvironment) => {
    setConnectingEnvId(env.environmentId);
    try {
      const result = await connectSingleDiscovered(env);
      if (result.ok) {
        toastManager.add({
          type: "success",
          title: gt`Connected to ${{ label: env.label }}`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Could not connect to ${{ label: env.label }}`,
          description:
            result.error ??
            gt`Make sure the machine is online and signed into the same GitHub account.`,
        });
      }
    } finally {
      setConnectingEnvId(null);
    }
  };

  const handleConnectAllDiscovered = async () => {
    const pending = remoteDiscovered.filter((env) => !connectedIdSet.has(env.environmentId));
    if (pending.length === 0) return;
    setConnectingAll(true);
    let connectedCount = 0;
    try {
      for (const env of pending) {
        setConnectingEnvId(env.environmentId);
        const result = await connectSingleDiscovered(env);
        if (result.ok) connectedCount += 1;
      }
      toastManager.add({
        type: connectedCount > 0 ? "success" : "error",
        title:
          connectedCount > 0
            ? gt`Connected ${{ count: connectedCount }} of ${{ total: pending.length }} Macs`
            : gt`Could not reach any offline Macs right now`,
      });
    } finally {
      setConnectingEnvId(null);
      setConnectingAll(false);
    }
  };

  const tunnelStatusText =
    tunnel?.phase === "running"
      ? gt`Online (${{ count: tunnel.readyConnections ?? 0 }} edge connections)`
      : tunnel?.phase === "starting"
        ? gt`Connecting…`
        : tunnel?.phase === "error"
          ? gt`Error`
          : gt`Not enabled`;

  const unlinkedCount = remoteDiscovered.filter((e) => !connectedIdSet.has(e.environmentId)).length;

  return (
    <div className="space-y-4">
      {/* App Updates Bar (GitHub Releases, zero electron-updater) */}
      <div className="rounded-xl border border-border bg-card/40 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <ArrowDownToLineIcon className="size-4 text-muted-foreground" />
            <div>
              <p className="text-sm font-medium text-foreground">
                <T>mTalk Updates</T>
              </p>
              <p className="text-xs text-muted-foreground">
                {localUpdate?.current.releaseTag ? (
                  <>
                    <T>
                      Running{" "}
                      <span className="font-mono text-foreground">
                        <Var>{localUpdate.current.releaseTag}</Var>
                      </span>
                    </T>
                    {localUpdate.current.commit ? (
                      <span className="font-mono"> ({localUpdate.current.commit})</span>
                    ) : null}
                  </>
                ) : (
                  <T>Running local build</T>
                )}
                {localUpdate?.latestTag && !localUpdate.updateAvailable ? (
                  <>
                    {" · "}
                    <span className="text-success">
                      <T>Up to date</T>
                    </span>
                  </>
                ) : null}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {localUpdate?.updateAvailable && localUpdate.latestTag ? (
              localUpdate.current.canSelfUpdate ? (
                <Button
                  size="xs"
                  disabled={updatingEnvId === primaryEnvironmentId}
                  onClick={() =>
                    void handleApplyUpdate(
                      primaryEnvironmentId,
                      gt`this Mac`,
                      localUpdate.latestTag ?? undefined,
                    )
                  }
                >
                  <ArrowDownToLineIcon className="size-3.5" />
                  {updatingEnvId === primaryEnvironmentId ? (
                    <T>Downloading & restarting…</T>
                  ) : (
                    <T>
                      Update to <Var>{localUpdate.latestTag}</Var>
                    </T>
                  )}
                </Button>
              ) : localUpdate.releaseUrl ? (
                <a
                  href={localUpdate.releaseUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent"
                >
                  <T>
                    Release <Var>{localUpdate.latestTag}</Var>
                  </T>
                  <ExternalLinkIcon className="size-3" />
                </a>
              ) : null
            ) : null}

            <Button
              variant="outline"
              size="xs"
              disabled={checkingUpdates}
              onClick={() => void handleCheckAllUpdates()}
            >
              <RefreshCwIcon className={`size-3.5 ${checkingUpdates ? "animate-spin" : ""}`} />
              <T>Check for updates</T>
            </Button>
          </div>
        </div>
      </div>

      {/* Main Fleet Card: Guided 3-step flow until wired, then crisp Fleet Status */}
      <div className="rounded-xl border border-border bg-card/40 p-4 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex items-center gap-2">
            <GithubIcon className="size-4 text-muted-foreground" />
            <div>
              <h3 className="text-sm font-medium text-foreground">
                {allSetupDone && !showSetupEditor ? (
                  <T>Your mTalk Fleet</T>
                ) : (
                  <T>Guided Fleet Setup</T>
                )}
              </h3>
              <p className="text-xs text-muted-foreground">
                {allSetupDone && !showSetupEditor ? (
                  <T>
                    Signed in as{" "}
                    <span className="font-mono text-foreground">
                      @<Var>{profile?.ownerLogin}</Var>
                    </span>
                    {" · "}
                    <span className="font-mono text-foreground">
                      <Var>{tunnel?.hostname}</Var>
                    </span>
                    {" ("}
                    <Var>{tunnelStatusText}</Var>
                    {")"}
                  </T>
                ) : (
                  <T>
                    Connect this Mac once and every other Mac and iPhone discovers it automatically.
                  </T>
                )}
              </p>
            </div>
          </div>

          {allSetupDone ? (
            <div className="flex items-center gap-1.5">
              <Button
                variant="outline"
                size="xs"
                disabled={syncBusy}
                onClick={() => void handleSyncNow()}
              >
                <RefreshCwIcon className={`size-3.5 ${syncBusy ? "animate-spin" : ""}`} />
                <T>Sync</T>
              </Button>
              <Button variant="ghost" size="xs" onClick={() => setShowSetupEditor((v) => !v)}>
                <Settings2Icon className="size-3.5" />
                {showSetupEditor ? <T>Done</T> : <T>Edit setup</T>}
              </Button>
            </div>
          ) : null}
        </div>

        {/* Guided 3-Step Setup Flow */}
        {!allSetupDone || showSetupEditor ? (
          <div className="space-y-3">
            {/* STEP 1: GitHub Identity */}
            <div className="rounded-lg border border-border bg-background/60 p-3.5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {step1Done ? (
                    <CheckCircle2Icon className="size-4 text-success" />
                  ) : (
                    <span className="flex size-5 items-center justify-center rounded-full bg-primary text-2xs font-semibold text-primary-foreground">
                      1
                    </span>
                  )}
                  <span className="text-xs font-semibold text-foreground">
                    <T>Sign in with GitHub</T>
                  </span>
                  {profile?.signedIn && profile.ownerLogin ? (
                    <span className="text-xs text-muted-foreground">
                      @{profile.ownerLogin}
                      {profile.configRepo ? ` · ${profile.configRepo.fullName}` : ""}
                    </span>
                  ) : null}
                </div>
                {profile?.signedIn ? (
                  <Button variant="ghost" size="xs" onClick={() => void handleSignOut()}>
                    <LogOutIcon className="size-3.5" />
                    <T>Sign out</T>
                  </Button>
                ) : null}
              </div>

              {!profile?.signedIn ? (
                <div className="space-y-2.5 pl-7">
                  {!deviceAuth ? (
                    <>
                      <p className="text-xs text-muted-foreground">
                        <T>
                          Uses your private{" "}
                          <span className="font-mono text-foreground">
                            <Var>{DEFAULT_MTALK_CONFIG_REPO_NAME}</Var>
                          </span>{" "}
                          repository as your personal fleet directory, with zero mTalk servers or
                          accounts.
                        </T>
                      </p>

                      {!hasBakedClientId || showCustomGithubApp ? (
                        <div className="grid gap-2 sm:grid-cols-2">
                          <div className="space-y-1">
                            <label className="text-2xs font-medium text-muted-foreground">
                              <T>GitHub App Client ID</T>
                            </label>
                            <Input
                              value={githubClientId}
                              onChange={(e) => setGithubClientId(e.target.value)}
                              placeholder={gt`Iv23...`}
                              size="sm"
                            />
                          </div>
                          <div className="space-y-1">
                            <label className="text-2xs font-medium text-muted-foreground">
                              <T>App slug (optional)</T>
                            </label>
                            <Input
                              value={githubAppSlug}
                              onChange={(e) => setGithubAppSlug(e.target.value)}
                              placeholder="mtalk-fleet"
                              size="sm"
                            />
                          </div>
                        </div>
                      ) : null}

                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          size="xs"
                          disabled={authBusy || (!hasBakedClientId && !githubClientId.trim())}
                          onClick={() => void handleStartGitHubSignIn()}
                        >
                          <GithubIcon className="size-3.5" />
                          {authBusy ? <T>Starting sign-in…</T> : <T>Sign in with GitHub</T>}
                        </Button>
                        {hasBakedClientId ? (
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 text-2xs text-muted-foreground hover:text-foreground"
                            onClick={() => setShowCustomGithubApp((v) => !v)}
                          >
                            {showCustomGithubApp ? (
                              <ChevronDownIcon className="size-3" />
                            ) : (
                              <ChevronRightIcon className="size-3" />
                            )}
                            <T>Use custom GitHub App</T>
                          </button>
                        ) : null}
                      </div>
                    </>
                  ) : (
                    <div className="rounded-lg border border-primary/40 bg-primary/5 p-3 space-y-2">
                      <p className="text-xs text-muted-foreground">
                        <T>Paste this code in the GitHub tab that just opened:</T>
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        <code className="rounded bg-background px-3 py-1.5 font-mono text-base font-semibold tracking-widest text-foreground">
                          {deviceAuth.userCode}
                        </code>
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={() => {
                            void navigator.clipboard?.writeText(deviceAuth.userCode);
                            toastManager.add({ type: "success", title: gt`Code copied` });
                          }}
                        >
                          <CopyIcon className="size-3.5" />
                          <T>Copy</T>
                        </Button>
                        <a
                          href={deviceAuth.verificationUri}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                        >
                          <T>Open github.com/login/device</T>
                          <ExternalLinkIcon className="size-3" />
                        </a>
                      </div>
                      <p className="text-2xs text-muted-foreground">
                        <T>Waiting for approval… this advances automatically.</T>
                      </p>
                    </div>
                  )}
                </div>
              ) : !profile.configRepo ? (
                <div className="space-y-2 pl-7">
                  <p className="text-xs text-warning">
                    <T>
                      Signed in as @<Var>{profile.ownerLogin}</Var>, but the GitHub App does not
                      have access to a{" "}
                      <span className="font-mono">
                        <Var>{DEFAULT_MTALK_CONFIG_REPO_NAME}</Var>
                      </span>{" "}
                      repo yet.
                    </T>
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <a
                      href={buildCreateConfigRepoUrl()}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent"
                    >
                      <T>Create private mtalk-config repo</T>
                      <ExternalLinkIcon className="size-3" />
                    </a>
                    {profile.githubAppSlug ? (
                      <a
                        href={buildGitHubAppInstallUrl(profile.githubAppSlug)}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-accent"
                      >
                        <T>Grant app access</T>
                        <ExternalLinkIcon className="size-3" />
                      </a>
                    ) : null}
                    <Button size="xs" disabled={syncBusy} onClick={() => void handleSyncNow()}>
                      <RefreshCwIcon className={`size-3.5 ${syncBusy ? "animate-spin" : ""}`} />
                      <T>Re-check</T>
                    </Button>
                  </div>
                </div>
              ) : profile.availableRepos.length > 1 ? (
                <div className="flex items-center gap-2 pl-7 text-xs">
                  <span className="text-muted-foreground">
                    <T>Repository:</T>
                  </span>
                  <select
                    className="rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
                    value={profile.configRepo.fullName}
                    onChange={(e) => void handleSelectRepo(e.target.value)}
                  >
                    {profile.availableRepos.map((repo) => (
                      <option key={repo.fullName} value={repo.fullName}>
                        {repo.fullName}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
            </div>

            {/* STEP 2: Personal Cloudflare Tunnel */}
            <div
              className={`rounded-lg border border-border bg-background/60 p-3.5 space-y-3 ${
                !step1Done ? "opacity-75" : ""
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {step2Done ? (
                    <CheckCircle2Icon className="size-4 text-success" />
                  ) : (
                    <span className="flex size-5 items-center justify-center rounded-full bg-primary text-2xs font-semibold text-primary-foreground">
                      2
                    </span>
                  )}
                  <CloudIcon className="size-4 text-muted-foreground" />
                  <span className="text-xs font-semibold text-foreground">
                    <T>Enable Remote Access (Free Cloudflare Tunnel)</T>
                  </span>
                </div>
                {step2Done ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={tunnelBusy}
                    onClick={() => void handleDisconnectTunnel()}
                  >
                    <UnplugIcon className="size-3.5" />
                    <T>Disconnect</T>
                  </Button>
                ) : null}
              </div>

              {step2Done && tunnel ? (
                <div className="pl-7 text-xs text-muted-foreground">
                  <span className="font-mono text-foreground">{tunnel.publicUrl}</span>
                  {" · "}
                  <span>{tunnelStatusText}</span>
                </div>
              ) : (
                <div className="space-y-3 pl-7">
                  {tunnelSetupMode === "auto" ? (
                    <>
                      <p className="text-xs text-muted-foreground">
                        {tunnel?.cloudflaredCertPresent && tunnel.detectedDomain ? (
                          <T>
                            Cloudflare is already authorized for{" "}
                            <span className="font-mono text-foreground">
                              <Var>{tunnel.detectedDomain}</Var>
                            </span>
                            . One click creates a free tunnel and DNS record automatically.
                          </T>
                        ) : (
                          <T>
                            Opens Cloudflare in your browser once so you can pick your domain, then
                            creates a free tunnel and DNS record automatically. No API tokens
                            needed.
                          </T>
                        )}
                      </p>

                      <div className="max-w-xs space-y-1">
                        <label className="text-2xs font-medium text-muted-foreground">
                          <T>This Mac&apos;s short name</T>
                        </label>
                        <Input
                          value={cfSlug}
                          onChange={(e) => setCfSlug(e.target.value)}
                          placeholder="mbp"
                          size="sm"
                        />
                      </div>

                      {previewHostname ? (
                        <p className="text-2xs text-muted-foreground">
                          <T>
                            Public URL:{" "}
                            <span className="font-mono text-foreground">
                              https://<Var>{previewHostname}</Var>
                            </span>
                          </T>
                        </p>
                      ) : null}

                      <div className="flex flex-wrap items-center gap-3">
                        <Button
                          size="xs"
                          disabled={tunnelBusy}
                          onClick={() => void handleConfigureTunnel()}
                        >
                          <CloudIcon className="size-3.5" />
                          {tunnelBusy ? (
                            tunnel?.cloudflaredCertPresent ? (
                              <T>Creating tunnel…</T>
                            ) : (
                              <T>Waiting for Cloudflare login…</T>
                            )
                          ) : tunnel?.cloudflaredCertPresent ? (
                            <T>Enable Remote Access</T>
                          ) : (
                            <T>Connect with Cloudflare</T>
                          )}
                        </Button>
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 text-2xs text-muted-foreground hover:text-foreground"
                          onClick={() => setTunnelSetupMode("manual")}
                        >
                          <ChevronRightIcon className="size-3" />
                          <T>Advanced: paste tunnel or API token</T>
                        </button>
                      </div>
                    </>
                  ) : tunnelSetupMode === "api" ? (
                    <>
                      <div className="grid gap-2.5 sm:grid-cols-2">
                        <div className="space-y-1">
                          <label className="text-2xs font-medium text-muted-foreground">
                            <T>Your Cloudflare domain</T>
                          </label>
                          <Input
                            value={cfDomain}
                            onChange={(e) => setCfDomain(e.target.value)}
                            placeholder="example.com"
                            size="sm"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-2xs font-medium text-muted-foreground">
                            <T>This Mac&apos;s short name</T>
                          </label>
                          <Input
                            value={cfSlug}
                            onChange={(e) => setCfSlug(e.target.value)}
                            placeholder="mbp"
                            size="sm"
                          />
                        </div>
                      </div>

                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label className="text-2xs font-medium text-muted-foreground">
                            <T>Cloudflare API Token (used once, never stored)</T>
                          </label>
                          <a
                            href={CLOUDFLARE_TOKENS_URL}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-2xs font-medium text-primary hover:underline"
                          >
                            <T>Create token (Tunnel:Edit + DNS:Edit)</T>
                            <ExternalLinkIcon className="size-3" />
                          </a>
                        </div>
                        <Input
                          type="password"
                          value={cfApiToken}
                          onChange={(e) => setCfApiToken(e.target.value)}
                          placeholder={gt`Paste Cloudflare API token`}
                          size="sm"
                        />
                      </div>

                      <div className="flex flex-wrap items-center gap-3">
                        <Button
                          size="xs"
                          disabled={
                            tunnelBusy || !cfApiToken.trim() || !cfDomain.trim() || !cfSlug.trim()
                          }
                          onClick={() => void handleConfigureTunnel()}
                        >
                          {tunnelBusy ? (
                            <T>Provisioning tunnel…</T>
                          ) : (
                            <T>Create &amp; Connect Tunnel</T>
                          )}
                        </Button>
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 text-2xs text-muted-foreground hover:text-foreground"
                          onClick={() => setTunnelSetupMode("auto")}
                        >
                          <ChevronDownIcon className="size-3" />
                          <T>Back to 1-click Cloudflare</T>
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="grid gap-2.5 sm:grid-cols-2">
                        <div className="space-y-1">
                          <label className="text-2xs font-medium text-muted-foreground">
                            <T>Tunnel hostname</T>
                          </label>
                          <Input
                            value={manualHostname}
                            onChange={(e) => setManualHostname(e.target.value)}
                            placeholder="mtalk-mac.example.com"
                            size="sm"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-2xs font-medium text-muted-foreground">
                            <T>Tunnel token</T>
                          </label>
                          <Input
                            type="password"
                            value={manualToken}
                            onChange={(e) => setManualToken(e.target.value)}
                            placeholder="eyJhIjoi..."
                            size="sm"
                          />
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-3">
                        <Button
                          size="xs"
                          disabled={tunnelBusy || !manualHostname.trim() || !manualToken.trim()}
                          onClick={() => void handleConfigureTunnel()}
                        >
                          {tunnelBusy ? <T>Connecting…</T> : <T>Connect Tunnel</T>}
                        </Button>
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 text-2xs text-muted-foreground hover:text-foreground"
                          onClick={() => setTunnelSetupMode("api")}
                        >
                          <ChevronRightIcon className="size-3" />
                          <T>Use API token</T>
                        </button>
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 text-2xs text-muted-foreground hover:text-foreground"
                          onClick={() => setTunnelSetupMode("auto")}
                        >
                          <ChevronDownIcon className="size-3" />
                          <T>Back to 1-click Cloudflare</T>
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}

              {tunnel?.lastError ? (
                <p className="pl-7 text-xs text-destructive">{tunnel.lastError}</p>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* STEP 3 / Fleet Devices List */}
        {profile?.signedIn && profile.configRepo ? (
          <div className="rounded-lg border border-border bg-background/60 p-3.5 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                {!allSetupDone ? (
                  <span className="flex size-5 items-center justify-center rounded-full bg-muted text-2xs font-semibold text-muted-foreground">
                    3
                  </span>
                ) : null}
                <div>
                  <p className="text-xs font-semibold text-foreground">
                    <T>Other Macs in Your Fleet</T>
                  </p>
                  <p className="text-2xs text-muted-foreground">
                    <T>
                      Last synced: <Var>{formatSyncTime(profile.lastSyncedAt, gt`Never`)}</Var>
                    </T>
                  </p>
                </div>
              </div>

              {unlinkedCount > 0 ? (
                <Button
                  size="xs"
                  disabled={connectingAll || connectingEnvId !== null}
                  onClick={() => void handleConnectAllDiscovered()}
                >
                  <Link2Icon className="size-3.5" />
                  {connectingAll ? (
                    <T>Connecting all…</T>
                  ) : (
                    <T>
                      Connect all (<Var>{unlinkedCount}</Var>)
                    </T>
                  )}
                </Button>
              ) : null}
            </div>

            {profile.lastSyncError ? (
              <p className="text-xs text-destructive">{profile.lastSyncError}</p>
            ) : null}

            {remoteDiscovered.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                <T>
                  No other Macs published yet. Open mTalk on another Mac and complete Steps 1–2, or
                  open mTalk on iPhone and tap Sign in with GitHub.
                </T>
              </p>
            ) : (
              <div className="space-y-1.5">
                {remoteDiscovered.map((env) => {
                  const alreadyConnected = connectedIdSet.has(env.environmentId);
                  const bestEndpoint = sortPublishedEndpoints(env.endpoints)[0];
                  const remoteUpdate = updateChecks[env.environmentId] ?? null;
                  return (
                    <div
                      key={env.environmentId}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card/50 px-3 py-2"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-xs font-medium text-foreground">
                          {env.label}{" "}
                          <span className="font-normal text-muted-foreground">
                            ({env.platform})
                          </span>
                        </p>
                        <p className="truncate font-mono text-2xs text-muted-foreground">
                          {bestEndpoint
                            ? `${bestEndpoint.kind}: ${bestEndpoint.url}`
                            : gt`No endpoints`}
                          {remoteUpdate?.current.releaseTag
                            ? ` · ${remoteUpdate.current.releaseTag}`
                            : ""}
                        </p>
                      </div>

                      <div className="flex items-center gap-1.5">
                        {alreadyConnected &&
                        remoteUpdate?.updateAvailable &&
                        remoteUpdate.current.canSelfUpdate &&
                        remoteUpdate.latestTag ? (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={updatingEnvId === env.environmentId}
                            onClick={() =>
                              void handleApplyUpdate(
                                env.environmentId,
                                env.label,
                                remoteUpdate.latestTag ?? undefined,
                              )
                            }
                          >
                            <ArrowDownToLineIcon className="size-3.5" />
                            {updatingEnvId === env.environmentId ? <T>Updating…</T> : <T>Update</T>}
                          </Button>
                        ) : null}

                        {alreadyConnected ? (
                          <span className="rounded-full bg-success/15 px-2 py-0.5 text-2xs font-medium text-success">
                            <T>Connected</T>
                          </span>
                        ) : (
                          <Button
                            size="xs"
                            disabled={
                              connectingEnvId === env.environmentId || env.endpoints.length === 0
                            }
                            onClick={() => void handleConnectDiscovered(env)}
                          >
                            <Link2Icon className="size-3.5" />
                            {connectingEnvId === env.environmentId ? (
                              <T>Connecting…</T>
                            ) : (
                              <T>Connect</T>
                            )}
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <p className="text-2xs text-muted-foreground">
              <T>
                On iPhone: open mTalk → Add environment → tap Sign in with GitHub → Connect all
                Macs.
              </T>
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}
