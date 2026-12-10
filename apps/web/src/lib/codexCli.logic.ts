import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  CodexCliError,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg, part, plural } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";

const CODEX_CLI_TERMINAL_PREFIX = "codex-cli-";

const CODEX_CLI_TERMINAL_NUMBER_PATTERN =
  /^codex-cli-(\d+)(?:-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})?$/i;

const isCodexCliError = Schema.is(CodexCliError);

export interface CodexCliProviderCandidate {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly enabled: boolean;
  readonly displayName?: string | undefined;
}

export function isCodexCliTerminalId(terminalId: string): boolean {
  return terminalId.startsWith(CODEX_CLI_TERMINAL_PREFIX);
}

/** Codex CLI tabs only attach to a live session, so one not starting here and unknown to the server is dead. */
export function staleCodexCliTerminalIds(
  terminalIds: ReadonlyArray<string>,
  localSessionIds: ReadonlySet<string>,
  serverTerminalIds: ReadonlySet<string>,
): ReadonlyArray<string> {
  return terminalIds.filter(
    (terminalId) =>
      isCodexCliTerminalId(terminalId) &&
      !localSessionIds.has(terminalId) &&
      !serverTerminalIds.has(terminalId),
  );
}

/** A launch the user stopped ends with a `stopped` failure, which is expected; anything else is reported. */
export function shouldReportCodexCliLaunchFailure(error: unknown, closedByUser: boolean): boolean {
  return !closedByUser || !isCodexCliError(error) || error.reason !== "stopped";
}

function codexCliTerminalNumber(terminalId: string): string | undefined {
  return CODEX_CLI_TERMINAL_NUMBER_PATTERN.exec(terminalId)?.[1];
}

export function nextCodexCliTerminalId(
  existingTerminalIds: ReadonlyArray<string>,
  uniqueSuffix?: string,
): string {
  const usedIds = new Set(existingTerminalIds);
  const usedNumbers = new Set(existingTerminalIds.map(codexCliTerminalNumber));
  let nextIndex = 1;
  while (usedNumbers.has(String(nextIndex))) {
    nextIndex += 1;
  }
  let candidate = `${CODEX_CLI_TERMINAL_PREFIX}${nextIndex}${
    uniqueSuffix === undefined ? "" : `-${uniqueSuffix}`
  }`;
  while (usedIds.has(candidate)) {
    nextIndex += 1;
    candidate = `${CODEX_CLI_TERMINAL_PREFIX}${nextIndex}${
      uniqueSuffix === undefined ? "" : `-${uniqueSuffix}`
    }`;
  }
  return candidate;
}

export function getCodexCliTerminalLabel(terminalId: string, resolve: MessageResolver = m): string {
  const numericSuffix = codexCliTerminalNumber(terminalId);
  if (numericSuffix && numericSuffix !== "1") {
    return resolve(msg`Codex CLI ${{ number: numericSuffix }}`);
  }
  return resolve(msg("Codex CLI"));
}

function enabledCodexProviders<T extends CodexCliProviderCandidate>(
  providers: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return providers.filter((provider) => provider.driver === "codex" && provider.enabled);
}

export function orderCodexCliProviders<T extends CodexCliProviderCandidate>(
  providers: ReadonlyArray<T>,
  preferredInstanceId?: ProviderInstanceId | null,
): ReadonlyArray<T> {
  const enabled = enabledCodexProviders(providers);
  if (preferredInstanceId === undefined || preferredInstanceId === null) {
    return enabled;
  }
  const preferredIndex = enabled.findIndex(
    (provider) => provider.instanceId === preferredInstanceId,
  );
  if (preferredIndex <= 0) {
    return enabled;
  }
  return [
    enabled[preferredIndex]!,
    ...enabled.slice(0, preferredIndex),
    ...enabled.slice(preferredIndex + 1),
  ];
}

export function resolveDefaultCodexCliInstanceId(
  providers: ReadonlyArray<CodexCliProviderCandidate>,
  preferredInstanceId?: ProviderInstanceId | null,
): ProviderInstanceId | null {
  return orderCodexCliProviders(providers, preferredInstanceId)[0]?.instanceId ?? null;
}

export function formatCodexCliProviderLabel(
  provider: Pick<CodexCliProviderCandidate, "instanceId" | "displayName">,
): string {
  const displayName = provider.displayName?.trim();
  return displayName && displayName.length > 0 ? displayName : String(provider.instanceId);
}

export type TerminalCloseStrategy = "codex-cli" | "terminal";

export function resolveTerminalCloseStrategy(input: {
  readonly terminalId: string;
  readonly trackedCodexCliTerminalIds: ReadonlySet<string>;
}): TerminalCloseStrategy {
  return input.trackedCodexCliTerminalIds.has(input.terminalId) ||
    isCodexCliTerminalId(input.terminalId)
    ? "codex-cli"
    : "terminal";
}

export function codexCliErrorMessage(error: unknown, resolve: MessageResolver = m): string {
  if (isCodexCliError(error)) {
    switch (error.reason) {
      case "provider_unavailable":
        return resolve(msg("Turn on a Codex provider in Settings, then try again."));
      case "config_failed":
        return resolve(
          msg("VENATOR couldn't prepare the Codex CLI configuration, so it didn't start."),
        );
      case "unsafe_path":
        return resolve(msg("This folder can't be used for the Codex CLI."));
      case "launch_failed":
        return resolve(
          msg("The Codex CLI failed to start. Check your Codex provider setup and try again."),
        );
      case "delete_guard_untrusted":
        return resolve(
          msg(
            "VENATOR's delete guard couldn't be enabled for Codex, so the Codex CLI didn't start.",
          ),
        );
      case "sandbox_not_ready":
        return resolve(msg("Codex's Windows sandbox isn't ready, so the Codex CLI didn't start."));
      case "terminal_failed":
        return resolve(msg("The terminal for the Codex CLI couldn't be opened."));
      case "stopped":
        return resolve(msg("The Codex CLI was stopped while starting."));
    }
  }
  return thrownErrorMessage(error, resolve) ?? resolve(msg("Could not start the Codex CLI."));
}

export function residualProcessesWarningMessage(
  count: number,
  resolve: MessageResolver = m,
): string {
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} process could not be stopped.`,
        other: part`${{ count }} processes could not be stopped.`,
      },
    )}`,
  );
}
