import * as Command from "effect/ui/Command";
import { toAsciiDigits } from "@t3tools/client-runtime/ascii-digits";
import { ipcErrorMessage } from "@t3tools/shared/ipcError";
import { ConnectionOnboarding } from "@t3tools/client-runtime/connection";
import { errorI18nMessage, type MarkedText } from "@t3tools/client-runtime/errors";
import {
  DesktopDiscoveredSshHostSchema,
  DesktopSshEnvironmentTargetSchema,
  type DesktopDiscoveredSshHost,
  type DesktopSshEnvironmentTarget,
} from "@t3tools/contracts/ipc";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { DesktopBridgeRef } from "../../../lib/desktop.ts";
import { MarkedTextSchema } from "../../cloud/t3ConnectCommands.ts";

// apps/web's AddEnvironmentDialog SSH mode, ConnectionsSettings.logic's SSH parsing and
// state/desktopSshHosts. Provisioning runs through client-runtime's ConnectionOnboarding, whose
// SshEnvironmentGateway the connection platform backs with the desktop bridge.

export const SSH_PROTOCOL_NAME = "SSH";

const textOf = (error: unknown): MarkedText =>
  errorI18nMessage(error) ??
  (error instanceof Error && error.message.trim().length > 0
    ? [error.message]
    : [msg("Failed to connect SSH host.")]);

/** apps/web's formatDesktopSshConnectionError: drops Electron's IPC and tagged-error prefixes. */
export function formatSshConnectionError(text: MarkedText, m: M): string {
  const fallback = m(msg("Failed to connect SSH host."));
  return ipcErrorMessage(text.map((sentence) => m(sentence)).join(" ")).trim() || fallback;
}

/** apps/web's formatDesktopSshTarget. */
export function formatSshTarget(target: DesktopSshEnvironmentTarget): string {
  const host =
    target.port && target.hostname.includes(":") ? `[${target.hostname}]` : target.hostname;
  const authority = target.username ? `${target.username}@${host}` : host;
  return target.port ? `${authority}:${target.port}` : authority;
}

// known_hosts can list one host on several ports. Its own bracketed form keeps an IPv6
// host's port separate from the address; no portless known_hosts entry has that form.
export const sshHostSuggestionValue = (target: DesktopDiscoveredSshHost) =>
  target.port === null ? target.alias : `[${target.alias}]:${target.port}`;

/** apps/web's filterDiscoveredSshHosts: alias prefix matches first, then substring matches. */
export function filterDiscoveredSshHosts(
  hosts: ReadonlyArray<DesktopDiscoveredSshHost>,
  query: string,
): ReadonlyArray<DesktopDiscoveredSshHost> {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) return hosts;
  const prefix: Array<DesktopDiscoveredSshHost> = [];
  const substring: Array<DesktopDiscoveredSshHost> = [];
  for (const host of hosts) {
    const alias = host.alias.toLowerCase();
    if (alias.startsWith(normalized)) prefix.push(host);
    else if (alias.includes(normalized) || host.hostname.toLowerCase().includes(normalized)) {
      substring.push(host);
    }
  }
  return [...prefix, ...substring];
}

function decodeSshUriUsername(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** apps/web's parseManualDesktopSshTarget; fails with the message to show. */
export function parseManualSshTarget(
  input: { readonly host: string; readonly username: string; readonly port: string },
  m: M,
): { readonly target: DesktopSshEnvironmentTarget } | { readonly error: string } {
  const rawHost = input.host.trim();
  if (rawHost.length === 0) return { error: m(msg("SSH host or alias is required.")) };
  // `ssh` also accepts its URI form, ssh://[user@]host[:port][/], with a percent-encoded user.
  const sshUri = /^ssh:\/\/(.*?)\/?$/iu.exec(rawHost);
  let hostname = (sshUri ? sshUri[1]! : rawHost).replace(
    /:[\d\u0660-\u0669\u06f0-\u06f9]+$/u,
    toAsciiDigits,
  );
  let username = input.username.trim() || null;
  let port: number | null = null;

  const atIndex = hostname.lastIndexOf("@");
  if (atIndex > 0) {
    const inlineUsername = hostname.slice(0, atIndex).trim();
    hostname = hostname.slice(atIndex + 1).trim();
    if (!username && inlineUsername.length > 0) {
      username = sshUri ? decodeSshUriUsername(inlineUsername) : inlineUsername;
    }
  }

  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/u.exec(hostname);
  if (bracketed) {
    hostname = bracketed[1]!.trim();
    if (bracketed[2]) port = Number.parseInt(bracketed[2], 10);
  } else {
    const segments = hostname.split(":");
    if (segments.length === 2 && /^\d+$/u.test(segments[1] ?? "")) {
      hostname = segments[0]!.trim();
      port = Number.parseInt(segments[1]!, 10);
    }
  }

  // As apps/web: Persian and Arabic-Indic digits read as the port they spell.
  const rawPort = toAsciiDigits(input.port.trim());
  if (rawPort.length > 0) {
    port = /^\d+$/u.test(rawPort) ? Number.parseInt(rawPort, 10) : Number.NaN;
  }
  if (hostname.length === 0) return { error: m(msg("SSH host or alias is required.")) };
  if (port !== null && (!Number.isInteger(port) || port <= 0 || port > 65_535)) {
    return { error: m(msg("SSH port must be between 1 and 65535.")) };
  }
  return { target: { alias: hostname, hostname, username, port } };
}

export const SshHostsResult = Schema.Struct({
  hosts: Schema.Array(DesktopDiscoveredSshHostSchema),
  error: Schema.NullOr(MarkedTextSchema),
});

/** Reads the desktop's SSH config and known_hosts each time the SSH mode opens. */
export class DiscoverSshHosts extends Command.Service<DiscoverSshHosts>()("t3/DiscoverSshHosts", {
  success: SshHostsResult,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(DesktopBridgeRef),
      (desktopBridge) => () =>
        Effect.tryPromise({
          try: async () => {
            if (desktopBridge === undefined) throw new Error("unavailable");
            return desktopBridge.discoverSshHosts();
          },
          catch: () => ({ hosts: [], error: [msg("Failed to discover SSH hosts.")] }),
        }).pipe(
          Effect.map((hosts) => ({ hosts: [...hosts], error: null })),
          Effect.catch(Effect.succeed),
        ),
    ),
  );
}

export const SshConnectOutcome = Schema.Struct({
  /** The target that was tried, with what the SSH config resolved for a discovered host. */
  target: Schema.NullOr(DesktopSshEnvironmentTargetSchema),
  error: Schema.NullOr(MarkedTextSchema),
});
export type SshConnectOutcome = typeof SshConnectOutcome.Type;

/**
 * Provisions T3 Code over SSH and saves the environment. A discovered host is resolved through
 * the SSH config first, keeping the port its known_hosts entry named.
 */
export class ConnectSshEnvironment extends Command.Service<ConnectSshEnvironment>()(
  "t3/ConnectSshEnvironment",
  {
    args: {
      target: DesktopSshEnvironmentTargetSchema,
      resolveAlias: Schema.Boolean,
      expectedEnvironmentId: Schema.NullOr(EnvironmentId),
    },
    success: SshConnectOutcome,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      // The app's connection layer provides it; memory test layers don't.
      const onboarding = yield* Effect.serviceOption(ConnectionOnboarding.ConnectionOnboarding);
      const desktopBridge = yield* DesktopBridgeRef;
      return ({ target, resolveAlias, expectedEnvironmentId }) =>
        Effect.gen(function* () {
          if (Option.isNone(onboarding) || desktopBridge === undefined) {
            return yield* Effect.fail<SshConnectOutcome>({
              target: null,
              error: [msg("SSH environments are only available in the desktop app.")],
            });
          }
          const bridge = desktopBridge;
          const resolved: DesktopSshEnvironmentTarget = resolveAlias
            ? yield* Effect.tryPromise({
                try: () => bridge.resolveSshHost(target.alias),
                catch: (cause): SshConnectOutcome => ({ target: null, error: textOf(cause) }),
              }).pipe(
                Effect.map((found) =>
                  target.port === null ? found : { ...found, port: target.port },
                ),
              )
            : target;
          return yield* onboarding.value
            .registerSsh({
              target: resolved,
              label: "",
              ...(expectedEnvironmentId === null ? {} : { expectedEnvironmentId }),
            })
            .pipe(
              Effect.as<SshConnectOutcome>({ target: resolved, error: null }),
              Effect.mapError((error): SshConnectOutcome => ({
                target: resolved,
                error: textOf(error),
              })),
            );
        }).pipe(Effect.catch(Effect.succeed));
    }),
  );
}
