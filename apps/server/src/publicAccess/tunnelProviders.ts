/**
 * Pure parts of the tunnel helpers: the command each provider runs and the readers that pull a
 * public URL out of its output. Each provider notes the CLI version it was checked against; a
 * parser that finds nothing leaves the helper in `failed`, never hanging.
 */
import type {
  PublicAccessSettings,
  PublicAccessTunnelProvider,
  PublicAccessTunnelSettings,
} from "@t3tools/contracts";
import { normalizePublicUrl } from "@t3tools/shared/publicUrl";

const DEFAULT_FUNNEL_PORT = 8443;
// Not 443: Tailscale Serve may hold it, and `tailscale funnel --https=443 off` drops every handler there.
export const FUNNEL_PORTS: ReadonlyArray<number> = [8443, 10000];

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
// zrok 2 names a reserved share `<namespace>:<name>`.
const ZROK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)?$/u;

/** What the setting says is wrong with it, or null. Shared by the CLI, the service and settings writes. */
export function validatePublicAccess(value: PublicAccessSettings): string | null {
  if (value.url !== undefined) {
    const parsed = normalizePublicUrl(value.url);
    if (!parsed.ok) return parsed.reason;
  }
  const tunnel = value.tunnel;
  if (tunnel?.name !== undefined) {
    if (tunnel.provider === "zrok" ? !ZROK_NAME.test(tunnel.name) : !NAME.test(tunnel.name)) {
      return tunnel.provider === "zrok"
        ? "The name may only hold letters, digits, dots, dashes and underscores, with one colon after a zrok 2 namespace."
        : "The name may only hold letters, digits, dots, dashes and underscores.";
    }
  }
  if (tunnel?.provider === "tailscale-funnel" && tunnel.port !== undefined) {
    if (!FUNNEL_PORTS.includes(tunnel.port)) {
      return `Tailscale Funnel runs on port ${FUNNEL_PORTS.join(" or ")} here.`;
    }
  }
  return null;
}

/** The setting as stored: validated, with the URL reduced to its origin. */
export function normalizePublicAccess(
  value: PublicAccessSettings,
):
  | { readonly ok: true; readonly value: PublicAccessSettings }
  | { readonly ok: false; readonly reason: string } {
  const problem = validatePublicAccess(value);
  if (problem !== null) return { ok: false, reason: problem };
  const parsed = value.url === undefined ? undefined : normalizePublicUrl(value.url);
  return { ok: true, value: parsed?.ok === true ? { ...value, url: parsed.url } : value };
}

// Checked by hand: cloudflared 2026.12.0 and zrok 2.0.x (no `share reserved`; a name is made with
// `create name` and shared with `--name-selection <namespace>:<name>`; zrok 1 is not supported).
// ngrok 3.x and Tailscale 1.9x follow their documentation.
export interface TunnelCommand {
  /** Executables to try in order; the first one on PATH wins, with its own arguments. */
  readonly candidates: ReadonlyArray<{
    readonly executable: string;
    readonly args: ReadonlyArray<string>;
  }>;
}

/** Where the server listens, as a URL host (`127.0.0.1`, `[::1]`) and port. */
export interface LocalTarget {
  readonly host: string;
  readonly port: number;
}

const loopbackTarget = ({ host, port }: LocalTarget) => `http://${host}:${port}`;

/** Providers that run for as long as the tunnel does. Funnel is configured once and detaches. */
export type ForegroundTunnel = Omit<PublicAccessTunnelSettings, "provider"> & {
  readonly provider: Exclude<PublicAccessTunnelProvider, "tailscale-funnel">;
};

export function foregroundTunnelCommand(
  tunnel: ForegroundTunnel,
  local: LocalTarget,
): TunnelCommand {
  switch (tunnel.provider) {
    case "cloudflared":
      return {
        candidates: [
          {
            executable: "cloudflared",
            args: ["tunnel", "--no-autoupdate", "--url", loopbackTarget(local)],
          },
        ],
      };
    case "ngrok":
      return {
        candidates: [
          {
            executable: "ngrok",
            args: [
              "http",
              loopbackTarget(local),
              "--log",
              "stdout",
              "--log-format",
              "json",
              ...(tunnel.name === undefined ? [] : ["--url", tunnel.name]),
            ],
          },
        ],
      };
    case "zrok": {
      // zrok 2 ships as `zrok2` or `zrok` (Homebrew, the installer script). `zrok2` goes first:
      // beside it, `zrok` is usually zrok 1, which has no `--name-selection`.
      const args = [
        "share",
        "public",
        loopbackTarget(local),
        ...(tunnel.name === undefined
          ? []
          : [
              "--name-selection",
              tunnel.name.includes(":") ? tunnel.name : `public:${tunnel.name}`,
            ]),
        "--headless",
      ];
      return {
        candidates: [
          { executable: "zrok2", args },
          { executable: "zrok", args },
        ],
      };
    }
  }
}

export function funnelPort(tunnel: PublicAccessTunnelSettings): number {
  return tunnel.port ?? DEFAULT_FUNNEL_PORT;
}

export const funnelOnArgs = (tunnel: PublicAccessTunnelSettings, local: LocalTarget) => [
  "funnel",
  "--bg",
  `--https=${funnelPort(tunnel)}`,
  loopbackTarget(local),
];

/** `tailscale funnel` asks for approval in the admin console when Funnel is not enabled yet. */
export const funnelNeedsApproval = (output: string) =>
  /https:\/\/login\.tailscale\.com\//u.test(output);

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

// The last label needs a letter, so a version number like `2.0.12` is not a host.
const HOST = String.raw`[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)*\.[A-Za-z0-9-]*[A-Za-z][A-Za-z0-9-]*`;
const BARE_HOST = new RegExp(String.raw`endpoints:\s*(${HOST})(?![\w.-])|^\s*(${HOST})\s*$`, "u");
// zrok colours its log lines when it thinks it has a terminal.
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/gu;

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
      // `api.trycloudflare.com` is the endpoint that hands out quick tunnels, quoted in its errors.
      const match = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/u.exec(line);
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
      // zrok 2 prints a bare host (`abc123.shares.zrok.io`) with no scheme.
      const text = line.replace(ANSI_ESCAPE, "").replace(/\\n/gu, "\n");
      const match = HTTPS_URL.exec(text);
      if (match !== null) return originOf(match[0]);
      const bare = BARE_HOST.exec(text);
      return bare === null ? null : originOf(`https://${bare[1] ?? bare[2]}`);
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

/**
 * Names the failure without quoting CLI output, which can carry tokens. Clients show it after the
 * provider's name, so it does not repeat it.
 */
export function describeTunnelExit(tunnel: PublicAccessTunnelSettings, code: number): string {
  if (tunnel.provider === "cloudflared") {
    return `Stopped (exit code ${code}). Check this machine's internet connection, then try again.`;
  }
  if (tunnel.provider === "zrok" && tunnel.name !== undefined) {
    return `Stopped (exit code ${code}). A reserved name needs zrok 2 and a name created with \`zrok create name\`. Check both, then try again.`;
  }
  return `Stopped (exit code ${code}). Check that you are signed in to the tunnel's CLI, then try again.`;
}
