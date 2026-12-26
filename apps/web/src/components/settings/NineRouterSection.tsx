import type { DesktopBridge, NineRouterAction, NineRouterResult } from "@t3tools/contracts/ipc";
import { T, useGT } from "gt-react";
import {
  ActivityIcon,
  CheckIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FolderIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCwIcon,
  RouterIcon,
  ShieldCheckIcon,
  SquareIcon,
  TerminalIcon,
  WrenchIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTrigger } from "../ui/dialog";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { SettingsSection } from "./settingsLayout";

type Controls = NonNullable<DesktopBridge["nineRouter"]>;

function LiveLogs({ controls }: { controls: Controls }) {
  const gt = useGT();
  const [lines, setLines] = useState<readonly string[] | null>(null);
  const [failed, setFailed] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Poll the local log only while expanded.
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const next = await controls.logs();
        if (active) {
          setLines(next);
          setFailed(false);
        }
      } catch {
        if (active) setFailed(true);
      } finally {
        if (active) timer = setTimeout(() => void read(), 5000);
      }
    }
    void read();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [controls]);
  return (
    <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted/50 p-3 text-xs">
      {failed
        ? gt`Could not read the launcher log.`
        : lines === null
          ? gt`Loading…`
          : lines.join("\n") || gt`No log entries yet.`}
    </pre>
  );
}

/** Loopback dashboard URL from the launcher's reported port; null when the port is missing or invalid. */
function loopbackUrl(port: number, page: "dashboard" | "dashboard/cli-tools") {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return `http://127.0.0.1:${port}/${page}`;
}

function RouterPanel({ controls }: { controls: Controls }) {
  const gt = useGT();
  const [result, setResult] = useState<NineRouterResult | null>(null);
  const [pending, setPending] = useState<NineRouterAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState<NineRouterAction>("start");
  const [showLogs, setShowLogs] = useState(false);
  const [verified, setVerified] = useState(false);
  const request = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read the desktop process on entry and follow a startup already in progress.
  useEffect(() => {
    const id = ++request.current;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        const next = await controls.run("status");
        if (id !== request.current) return;
        setResult(next);
        if (next.busy) timer = setTimeout(() => void check(), 1500);
      } catch {
        if (id === request.current) setError(gt`Could not read router status.`);
      }
    }
    void check();
    return () => {
      ++request.current;
      clearTimeout(timer);
    };
  }, [controls, gt]);

  async function run(action: NineRouterAction) {
    const id = ++request.current;
    setPending(action);
    setError(null);
    setVerified(false);
    if (action !== "status") setRetry(action);
    try {
      const next = await controls.run(action);
      if (id === request.current) {
        setResult(next);
        setVerified(action === "verify" && !next.error && !next.busy);
      }
    } catch {
      if (id === request.current) setError(gt`The desktop launcher could not be reached.`);
    } finally {
      if (id === request.current) setPending(null);
    }
  }

  const state = result?.status;
  const busy = pending !== null || result?.busy === true;
  const failure = error ?? result?.error;
  const dashboardUrl = state == null ? null : loopbackUrl(state.port ?? 0, "dashboard");
  const toolsUrl = state == null ? null : loopbackUrl(state.port ?? 0, "dashboard/cli-tools");
  async function openDashboard(url: string | null) {
    try {
      if (url && (await window.desktopBridge?.openExternal(url))) return;
    } catch {
      // Electron reports both rejected links and shell failures.
    }
    setError(gt`Could not open the dashboard.`);
  }

  const indicators = state
    ? ([
        [gt`Process`, state.running ? gt`Running` : gt`Stopped`, state.running],
        [gt`Health`, state.healthy ? gt`Online` : gt`Offline`, state.healthy],
        [
          gt`Authentication`,
          state.authenticated ? gt`Authenticated` : gt`Unauthenticated`,
          state.authenticated,
        ],
        [gt`Ownership`, state.owned ? gt`Vault` : gt`Unknown`, state.owned],
        [gt`Runtime`, state.installed ? gt`Installed` : gt`Missing`, state.installed],
        [gt`API key`, state.apiKeyConfigured ? gt`Ready` : gt`Missing`, state.apiKeyConfigured],
      ] as const)
    : [];
  return (
    <SettingsSection
      id="nine-router"
      title="9Router"
      icon={<RouterIcon className="size-4" />}
      titleAction={
        state?.version && <code className="text-xs text-muted-foreground">v{state.version}</code>
      }
    >
      <div className="space-y-3 p-3 sm:p-4">
        <div className="flex items-center gap-2 text-sm font-medium" role="status">
          <ActivityIcon className="size-4" />
          {busy
            ? gt`Working…`
            : failure
              ? gt`Attention needed`
              : state?.running
                ? gt`Running`
                : state
                  ? gt`Stopped`
                  : gt`Loading…`}
        </div>
        {indicators.length > 0 && (
          <dl className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
            {indicators.map(([label, value, ok]) => (
              <div key={label} className="rounded-md border border-border px-2.5 py-1.5">
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="flex items-center gap-1.5 text-sm font-medium">
                  <span
                    aria-hidden="true"
                    className={
                      ok
                        ? "size-1.5 rounded-full bg-primary"
                        : "size-1.5 rounded-full bg-destructive"
                    }
                  />
                  {value}
                </dd>
              </div>
            ))}
          </dl>
        )}
        {failure && (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/40 p-2 text-sm"
          >
            <span className="min-w-0 flex-1 break-words">{failure}</span>
            <Button
              variant="outline"
              size="compact"
              disabled={busy}
              onClick={() => void run(error ? "status" : retry)}
            >
              <RotateCwIcon />
              <T>Retry</T>
            </Button>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            size="compact"
            disabled={busy || !state?.installed || state.running}
            onClick={() => void run("start")}
          >
            <PlayIcon />
            <T>Start</T>
          </Button>
          <Button
            variant="outline"
            size="compact"
            disabled={busy || !state?.installed}
            onClick={() => void run("restart")}
          >
            <RotateCwIcon />
            <T>Restart</T>
          </Button>
          <Button
            variant="outline"
            size="compact"
            disabled={busy || !state?.installed}
            onClick={() => void run("update")}
          >
            <DownloadIcon />
            <T>Update</T>
          </Button>
          <Button
            variant="outline"
            size="compact"
            disabled={busy || !state?.running}
            onClick={() => void run("stop")}
          >
            <SquareIcon />
            <T>Stop</T>
          </Button>
          <Button
            variant="outline"
            size="compact"
            disabled={!state?.running || !dashboardUrl || busy}
            onClick={() => void openDashboard(dashboardUrl)}
          >
            <ExternalLinkIcon />
            <T>Dashboard</T>
          </Button>
          <Button
            variant="outline"
            size="compact"
            disabled={pending !== null}
            onClick={() => void run("status")}
          >
            <RefreshCwIcon />
            <T>Refresh</T>
          </Button>
        </div>
        {result?.message && !failure && (
          <p className="text-xs text-muted-foreground">{result.message}</p>
        )}
        <p className="text-xs text-muted-foreground">
          <T>Starts automatically when T3 Code opens.</T>
        </p>
        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
          <Button
            variant="ghost"
            size="compact"
            aria-expanded={showLogs}
            onClick={() => setShowLogs(!showLogs)}
          >
            <TerminalIcon />
            <T>Live logs</T>
          </Button>
          <Button
            variant="ghost"
            size="compact"
            disabled={!state?.running || !toolsUrl || busy}
            onClick={() => void openDashboard(toolsUrl)}
          >
            <WrenchIcon />
            <T>Tools &amp; config</T>
          </Button>
          <Button variant="ghost" size="compact" disabled={busy} onClick={() => void run("verify")}>
            {verified ? <CheckIcon /> : <ShieldCheckIcon />}
            {verified ? gt`Runtime verified` : gt`Verify runtime`}
          </Button>
          <Button
            variant="ghost"
            size="compact"
            onClick={() =>
              void controls
                .openLogsFolder()
                .catch(() => setError(gt`Could not open the logs folder.`))
            }
          >
            <FolderIcon />
            <T>Logs folder</T>
          </Button>
        </div>
        {showLogs && <LiveLogs controls={controls} />}
      </div>
    </SettingsSection>
  );
}

export function NineRouterMenuItem() {
  const controls = window.desktopBridge?.nineRouter;
  if (!controls) return null;
  const label = "9Router";
  return (
    <SidebarMenuItem className="shrink-0">
      <Dialog>
        <SharedTooltipTrigger
          label={label}
          render={
            <DialogTrigger render={<SidebarMenuButton aria-label={label} size="icon" />}>
              <RouterIcon />
            </DialogTrigger>
          }
        />
        <DialogPopup aria-label={label} className="max-w-2xl overflow-y-auto">
          <div className="p-4 sm:p-6">
            <RouterPanel controls={controls} />
          </div>
        </DialogPopup>
      </Dialog>
    </SidebarMenuItem>
  );
}
