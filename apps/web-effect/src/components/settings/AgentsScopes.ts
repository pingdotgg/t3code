import {
  AuthDiagnosticsReadScope,
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  AuthRelayConfigureScope,
  AuthStandardClientScopes,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
} from "@t3tools/contracts/auth";
import { AUTH_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import { mSource, msg } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import type { M } from "gt-i18n";

/** The scopes a pairing link can grant. Titles and descriptions are `msg()` strings. */
export const AGENTS_SCOPE_OPTIONS: ReadonlyArray<{
  readonly scope: string;
  readonly title: string;
  readonly description: string;
}> = AUTH_SCOPE_OPTIONS.filter((option) => option.scope !== AuthRelayConfigureScope);

export const STANDARD_SCOPES: ReadonlyArray<string> = AuthStandardClientScopes;
export const READ_ONLY_SCOPES: ReadonlyArray<string> = [
  AuthOrchestrationReadScope,
  AuthFilesystemReadScope,
  AuthDiagnosticsReadScope,
  AuthTerminalReadScope,
];
export const TERMINAL_OPERATE_SCOPE: string = AuthTerminalOperateScope;

/** Access levels for linked environments and MCP clients. Labels are `msg()` messages. */
export const AGENTS_ACCESS_LEVELS: ReadonlyArray<{
  readonly access: "read-only" | "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  readonly label: Marked;
  readonly description: string;
}> = [
  {
    access: "read-only",
    label: msg("Read only"),
    description: msg("Read projects and threads. Cannot start, message or change anything."),
  },
  {
    access: "approval-required",
    label: msg({ context: "permission mode, agent asks before acting" })`Supervised`,
    description: msg("Ask before commands and file changes."),
  },
  {
    access: "auto-accept-edits",
    label: msg("Auto-accept edits"),
    description: msg("Auto-approve edits, ask before other actions."),
  },
  {
    access: "auto",
    label: msg({ context: "permission mode, provider approves routine actions" })`Auto`,
    description: msg("Supported providers approve routine actions; others still ask."),
  },
  {
    access: "full-access",
    label: msg("Full access"),
    description: msg("Allow commands and edits without prompts."),
  },
];

/** The resolved label for an access level, or the raw value for one this build doesn't know. */
export const accessLevelLabel = (access: string, resolve: M = mSource) => {
  const level = AGENTS_ACCESS_LEVELS.find((entry) => entry.access === access);
  return level ? resolve(level.label) : access;
};
