import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts";

export function formatSshTargetDestination(target: DesktopSshEnvironmentTarget): string {
  const host =
    target.port !== null && target.hostname.includes(":")
      ? `[${target.hostname}]`
      : target.hostname;
  const authority = target.username ? `${target.username}@${host}` : host;
  return target.port !== null ? `${authority}:${target.port}` : authority;
}

export function formatSshTargetAddress(target: DesktopSshEnvironmentTarget): string {
  const host =
    target.port !== null && target.alias.includes(":") ? `[${target.alias}]` : target.alias;
  return target.port !== null ? `${host}:${target.port}` : host;
}

export function sshTargetKey(target: DesktopSshEnvironmentTarget): string {
  const identityFile = target.identityFile?.trim() || undefined;
  const certificateFile = target.certificateFile?.trim() || undefined;
  return identityFile === undefined && certificateFile === undefined
    ? JSON.stringify([target.alias, target.hostname, target.username, target.port])
    : JSON.stringify([
        target.alias,
        target.hostname,
        target.username,
        target.port,
        identityFile ?? null,
        certificateFile ?? null,
      ]);
}
