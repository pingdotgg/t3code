import type { AuthClientSession, EnvironmentId } from "@t3tools/contracts";
import { mFallback, msg, type M } from "gt-i18n";

export interface RelayLabelEntry {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

function suffixToken(environmentId: string): string {
  const stripped = environmentId.replace(/[^a-zA-Z0-9]/g, "");
  return stripped.length > 0 ? stripped : environmentId;
}

/**
 * Keeps unique T3 Connect computer labels as-is and adds the shortest distinct ID suffix
 * to colliding labels so desktop and mobile always name the same target identically.
 */
export function disambiguateRelayEnvironmentLabels(
  environments: ReadonlyArray<RelayLabelEntry>,
): ReadonlyMap<EnvironmentId, string> {
  const byLabel = new Map<string, Array<RelayLabelEntry>>();
  for (const environment of environments) {
    const label = environment.label.trim() || environment.environmentId;
    const group = byLabel.get(label);
    if (group) {
      group.push(environment);
    } else {
      byLabel.set(label, [environment]);
    }
  }

  const resolved = new Map<EnvironmentId, string>();
  for (const [label, group] of byLabel) {
    if (group.length === 1) {
      resolved.set(group[0]!.environmentId, label);
      continue;
    }

    const tokens = group.map((entry) => ({
      environmentId: entry.environmentId,
      token: suffixToken(entry.environmentId),
    }));
    const maxLen = Math.max(...tokens.map((entry) => entry.token.length));
    let suffixLength = 4;
    while (suffixLength < maxLen) {
      const seen = new Set(tokens.map((entry) => entry.token.slice(-suffixLength).toLowerCase()));
      if (seen.size === tokens.length) {
        break;
      }
      suffixLength += 2;
    }

    const finalSeen = new Set<string>();
    for (const { environmentId, token } of tokens) {
      const suffix = token.slice(-suffixLength).toLowerCase();
      const disambiguator = finalSeen.has(suffix) ? environmentId : suffix;
      finalSeen.add(disambiguator);
      resolved.set(environmentId, `${label} (${disambiguator})`);
    }
  }
  return resolved;
}

export interface ClerkAccountUserLike {
  readonly primaryEmailAddress?: { readonly emailAddress?: string | null } | null;
  readonly emailAddresses?: ReadonlyArray<{ readonly emailAddress?: string | null }> | null;
  readonly fullName?: string | null;
  readonly username?: string | null;
}

export function formatClerkAccountLabel(
  user: ClerkAccountUserLike | null | undefined,
): string | null {
  if (!user) return null;
  const primaryEmail = user.primaryEmailAddress?.emailAddress?.trim();
  if (primaryEmail) return primaryEmail;
  const fallbackEmail = user.emailAddresses
    ?.find((entry) => entry.emailAddress?.trim())
    ?.emailAddress?.trim();
  if (fallbackEmail) return fallbackEmail;
  const fullName = user.fullName?.trim();
  if (fullName) return fullName;
  const username = user.username?.trim();
  if (username) return username;
  return null;
}

const OAUTH_METHOD_LABELS: Readonly<Record<string, string>> = {
  oauth_github: "GitHub",
  oauth_google: "Google",
  oauth_apple: "Apple",
  oauth_microsoft: "Microsoft",
  oauth_discord: "Discord",
  oauth_slack: "Slack",
  oauth_gitlab: "GitLab",
  oauth_bitbucket: "Bitbucket",
  oauth_linear: "Linear",
};

/**
 * Formats Clerk's `client.lastAuthenticationStrategy` into a human-readable sign-in method,
 * returning null when unknown so clients never guess from linked profiles.
 */
export function formatClerkAuthMethodLabel(
  strategy: string | null | undefined,
  resolve: M = mFallback,
): string | null {
  if (!strategy) return null;
  const oauthLabel = OAUTH_METHOD_LABELS[strategy];
  if (oauthLabel) return oauthLabel;
  switch (strategy) {
    case "email_code":
    case "email_link":
    case "email_address":
      return resolve(msg("Email"));
    case "password":
      return resolve(msg("Password"));
    case "passkey":
      return resolve(msg("Passkey"));
    case "phone_code":
      return resolve(msg("Phone"));
    case "username":
      return resolve(msg("Username"));
    default:
      return null;
  }
}

export interface ClerkAuthClientSource {
  readonly client?: { readonly lastAuthenticationStrategy?: string | null } | null;
}

/** The sign-up the Clerk client holds, if any. A new attempt replaces it with a new id. */
export function readClerkSignUpId(
  clerk:
    | { readonly client?: { readonly signUp?: { readonly id?: string } | null } | null }
    | null
    | undefined,
): string | null {
  return clerk?.client?.signUp?.id ?? null;
}

/** The strategy of the last sign-in on this Clerk client, which outlives a sign-out. */
export function readClerkLastAuthenticationStrategy(
  clerk: ClerkAuthClientSource | null | undefined,
): string | null {
  return clerk?.client?.lastAuthenticationStrategy ?? null;
}

export function readClerkAuthMethodLabel(
  clerk: ClerkAuthClientSource | null | undefined,
  resolve: M = mFallback,
): string | null {
  return formatClerkAuthMethodLabel(readClerkLastAuthenticationStrategy(clerk), resolve);
}

/** True for an active remote mobile or tablet client session (excluding the caller's own session). */
export function isConnectedMobileClientSession(session: AuthClientSession): boolean {
  return (
    session.connected &&
    !session.current &&
    (session.client.deviceType === "mobile" || session.client.deviceType === "tablet")
  );
}
