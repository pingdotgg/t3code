import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";

import { SshInvalidTargetError } from "./errors.ts";

const encoder = new TextEncoder();
const SAFE_SHELL_ARG = /^[\w@%+=:,./-]+$/u;
const INVALID_SSH_PATH_CONTROL_CHAR = /[\0\r\n]/u;

export function parseSshConfigOutput(stdout: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const [key, ...rest] = trimmed.split(/\s+/u);
    if (!key || rest.length === 0 || values.has(key)) {
      continue;
    }
    values.set(key, rest.join(" ").trim());
  }
  return values;
}

export function parseSshResolveOutput(alias: string, stdout: string): DesktopSshEnvironmentTarget {
  const values = parseSshConfigOutput(stdout);

  const hostname = values.get("hostname")?.trim() || alias;
  const username = values.get("user")?.trim() || null;
  const rawPort = values.get("port")?.trim() ?? "";
  const parsedPort = Number.parseInt(rawPort, 10);

  return {
    alias,
    hostname,
    username,
    port: Number.isInteger(parsedPort) ? parsedPort : null,
  };
}

function destinationConnectionKey(target: DesktopSshEnvironmentTarget): string {
  return `${target.alias}\u0000${target.hostname}\u0000${target.username ?? ""}\u0000${target.port ?? ""}`;
}

export function targetConnectionKey(target: DesktopSshEnvironmentTarget): string {
  const base = destinationConnectionKey(target);
  const identityFile = target.identityFile?.trim() ?? "";
  const certificateFile = target.certificateFile?.trim() ?? "";
  return identityFile.length === 0 && certificateFile.length === 0
    ? base
    : `${base}\u0000${identityFile}\u0000${certificateFile}`;
}

export const remoteStateKey = Effect.fn("ssh/command.remoteStateKey")(function* (
  target: DesktopSshEnvironmentTarget,
): Effect.fn.Return<string, never, Digest.Digest> {
  const digestService = yield* Digest.Digest;
  const digest = yield* digestService.digest(
    Digest.sha256,
    encoder.encode(destinationConnectionKey(target)),
  );
  return Hex.encode(digest).slice(0, 16);
});

function formatSshOptionValue(value: string): string {
  return /[\s"'#\\]/u.test(value)
    ? `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
    : value;
}

function buildSshHostSpec(target: DesktopSshEnvironmentTarget): string {
  const destination = target.alias.trim() || target.hostname.trim();
  if (destination.length === 0) {
    throw new Error("SSH target is missing its alias/hostname.");
  }
  if (target.identityFile && INVALID_SSH_PATH_CONTROL_CHAR.test(target.identityFile)) {
    throw new Error("SSH identity file path contains invalid control characters.");
  }
  if (target.certificateFile && INVALID_SSH_PATH_CONTROL_CHAR.test(target.certificateFile)) {
    throw new Error("SSH certificate file path contains invalid control characters.");
  }
  return target.username ? `${target.username}@${destination}` : destination;
}

export const buildSshHostSpecEffect = (
  target: DesktopSshEnvironmentTarget,
): Effect.Effect<string, SshInvalidTargetError> =>
  Effect.try({
    try: () => buildSshHostSpec(target),
    catch: (cause) =>
      new SshInvalidTargetError({
        message: cause instanceof Error ? cause.message : "SSH target is invalid.",
      }),
  });

export function baseSshArgs(
  target: DesktopSshEnvironmentTarget,
  input?: { readonly batchMode?: "yes" | "no" },
): string[] {
  const identityFile = target.identityFile?.trim();
  const certificateFile = target.certificateFile?.trim();
  return [
    "-o",
    `BatchMode=${input?.batchMode ?? "no"}`,
    "-o",
    "ConnectTimeout=10",
    "-o",
    "RemoteCommand=none",
    "-o",
    "RequestTTY=no",
    ...(target.port !== null ? ["-p", String(target.port)] : []),
    ...(identityFile ? ["-i", identityFile, "-o", "IdentitiesOnly=yes"] : []),
    ...(certificateFile ? ["-o", `CertificateFile=${formatSshOptionValue(certificateFile)}`] : []),
  ];
}

// `-F none` keeps the user's configured forwards out of T3's requests, and ProxyCommand=false
// fails closed instead of dialing the host directly once the master is gone.
export function controlMasterArgs(controlPath: string): string[] {
  return ["-F", "none", "-o", `ControlPath=${controlPath}`, "-o", "ProxyCommand=false"];
}

export function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// cmd.exe and PowerShell both read double quotes, but not POSIX single quotes.
function terminalArg(value: string, platform: NodeJS.Platform): string {
  if (SAFE_SHELL_ARG.test(value)) return value;
  return platform === "win32" ? `"${value}"` : shellSingleQuote(value);
}

export function hostKeyVerificationMessage(input: {
  readonly target: DesktopSshEnvironmentTarget;
  readonly hostSpec: string;
  readonly stderr: string;
  readonly platform: NodeJS.Platform;
}): string | null {
  const { target, hostSpec, stderr, platform } = input;
  if (!stderr.includes("Host key verification failed")) return null;
  const command = [
    "ssh",
    ...(target.port !== null ? ["-p", String(target.port)] : []),
    ...(hostSpec.startsWith("-") ? ["--"] : []),
    hostSpec,
  ]
    .map((arg) => terminalArg(arg, platform))
    .join(" ");
  const guidance = stderr.includes("REMOTE HOST IDENTIFICATION HAS CHANGED")
    ? `The host key for ${hostSpec} has changed since it was trusted. Only if you expect this change, remove the old key with the \`ssh-keygen -R\` command in the output below, run \`${command}\` in a terminal, check that the new host key fingerprint is the one you expect, then try again.`
    : `SSH could not verify the host key for ${hostSpec}. Run \`${command}\` in a terminal, check that the host key fingerprint is the one you expect, then try again.`;
  return `${guidance}\n\n${stderr.trim()}`;
}

export function sshTargetLogFields(target: DesktopSshEnvironmentTarget) {
  return {
    alias: target.alias,
    hostname: target.hostname,
    username: target.username,
    port: target.port,
    ...(target.identityFile ? { hasIdentityFile: true } : {}),
    ...(target.certificateFile ? { hasCertificateFile: true } : {}),
  };
}
