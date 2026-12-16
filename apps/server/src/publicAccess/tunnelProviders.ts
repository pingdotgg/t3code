/**
 * Pure parts of the tunnel helpers: the command each provider runs and the readers that pull a
 * public URL out of its output. Each provider notes the CLI version it was checked against; a
 * parser that finds nothing leaves the helper in `failed`, never hanging.
 */
import type { PublicAccessTunnelProvider, PublicAccessTunnelSettings } from "@t3tools/contracts";

export const DEFAULT_FUNNEL_PORT = 8443;
export const FUNNEL_PORTS: ReadonlyArray<number> = [443, 8443, 10000];

// Checked by hand: cloudflared 2026.12.0 prints the trycloudflare.com URL in a banner.
// ngrok 3.x, zrok 1.x (zrok 2 names its binary `zrok2`) and Tailscale 1.9x follow their documentation;
// those CLIs were not installed where this was written.
export interface TunnelCommand {
  /** Executable names to try in order; the first one on PATH wins. */
  readonly executables: ReadonlyArray<string>;
  readonly args: ReadonlyArray<string>;
}

const loopbackTarget = (port: number) => `http://127.0.0.1:${port}`;

/** Providers that run for as long as the tunnel does. Funnel is configured once and detaches. */
export type ForegroundTunnel = Omit<PublicAccessTunnelSettings, "provider"> & {
  readonly provider: Exclude<PublicAccessTunnelProvider, "tailscale-funnel">;
};

export function foregroundTunnelCommand(
  tunnel: ForegroundTunnel,
  localPort: number,
): TunnelCommand {
  switch (tunnel.provider) {
    case "cloudflared":
      return {
        executables: ["cloudflared"],
        args: ["tunnel", "--no-autoupdate", "--url", loopbackTarget(localPort)],
      };
    case "ngrok":
      return {
        executables: ["ngrok"],
        args: [
          "http",
          String(localPort),
          "--log",
          "stdout",
          "--log-format",
          "json",
          ...(tunnel.name === undefined ? [] : ["--url", tunnel.name]),
        ],
      };
    case "zrok":
      return {
        executables: ["zrok", "zrok2"],
        args:
          tunnel.name === undefined
            ? ["share", "public", loopbackTarget(localPort), "--headless"]
            : ["share", "reserved", tunnel.name, "--headless"],
      };
  }
}

export function funnelPort(tunnel: PublicAccessTunnelSettings): number {
  return tunnel.port ?? DEFAULT_FUNNEL_PORT;
}

export const funnelOnArgs = (tunnel: PublicAccessTunnelSettings, localPort: number) => [
  "funnel",
  "--bg",
  `--https=${funnelPort(tunnel)}`,
  loopbackTarget(localPort),
];

/** Turns off only the Funnel route on its own port, so Tailscale Serve on 443 stays. */
export const funnelOffArgs = (port: number) => ["funnel", `--https=${port}`, "off"];

/** Whether a reserved share or static domain keeps its URL across restarts. */
export function tunnelUrlIsStable(tunnel: PublicAccessTunnelSettings): boolean {
  switch (tunnel.provider) {
    case "tailscale-funnel":
      return true;
    case "cloudflared":
      return false;
    case "ngrok":
    case "zrok":
      return tunnel.name !== undefined;
  }
}

const HTTPS_URL = /https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(?::\d+)?/u;

const originOf = (value: string): string | null => {
  const url = URL.parse(value);
  return url !== null && url.protocol === "https:" ? url.origin : null;
};

/** The first public URL a tunnel's output line carries, or null. */
export function parseTunnelUrl(
  provider: Exclude<PublicAccessTunnelProvider, "tailscale-funnel">,
  line: string,
): string | null {
  switch (provider) {
    case "cloudflared": {
      const match = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/u.exec(line);
      return match === null ? null : match[0];
    }
    case "ngrok": {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return null;
      }
      if (typeof parsed !== "object" || parsed === null) return null;
      const entry = parsed as { msg?: unknown; url?: unknown };
      return entry.msg === "started tunnel" && typeof entry.url === "string"
        ? originOf(entry.url)
        : null;
    }
    case "zrok": {
      // zrok may log the endpoint on the line after its sentence, or inside a JSON message.
      const match = HTTPS_URL.exec(line.replace(/\\n/gu, "\n"));
      return match === null ? null : originOf(match[0]);
    }
  }
}

/**
 * zrok names its endpoint after "access your zrok share"; a URL elsewhere in the log (a docs
 * link, the API endpoint) must not count. `state.armed` carries the marker across lines.
 */
export function readZrokUrl(state: { armed: boolean }, line: string): string | null {
  if (/access your zrok share/iu.test(line)) {
    state.armed = true;
  }
  if (!state.armed) return null;
  const url = parseTunnelUrl("zrok", line);
  if (url !== null) state.armed = false;
  return url;
}

/** `tailscale funnel` prints "https://<name>.<tailnet>.ts.net[:port]/"; the dns name is a fallback. */
export function parseFunnelUrl(output: string): string | null {
  const match = /https:\/\/[A-Za-z0-9.-]+\.ts\.net(?::\d+)?/u.exec(output);
  return match === null ? null : match[0];
}

export function funnelUrlFor(magicDnsName: string, port: number): string {
  return port === 443 ? `https://${magicDnsName}` : `https://${magicDnsName}:${port}`;
}

/** Names the failure for the UI without quoting CLI output, which can carry tokens. */
export function describeTunnelExit(provider: PublicAccessTunnelProvider, code: number): string {
  return `${provider} stopped (exit code ${code}). Check that you are signed in to it, then try again.`;
}
