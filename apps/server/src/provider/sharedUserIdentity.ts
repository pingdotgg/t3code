import {
  ProviderInstanceId,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts/providerInstance";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";

/** Session subject prefix for an authenticated human user on a shared Hub server. */
const USER_SUBJECT_PREFIX = "user:";

export function normalizeUserEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function userSubjectForEmail(email: string): string {
  return `${USER_SUBJECT_PREFIX}${normalizeUserEmail(email)}`;
}

export function emailFromUserSubject(subject: string): string | null {
  if (!subject.startsWith(USER_SUBJECT_PREFIX)) return null;
  const email = normalizeUserEmail(subject.slice(USER_SUBJECT_PREFIX.length));
  return email.includes("@") ? email : null;
}

/** Stable, filesystem- and provider-id-safe slug derived from a user's email local-part. */
export function userSlugForEmail(email: string): string {
  const normalized = normalizeUserEmail(email);
  const local = normalized.split("@")[0] ?? normalized;
  const cleaned = local
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 32)
    .replace(/-+$/gu, "");
  return cleaned || "user";
}

/** Deterministic per-user provider instance id, capped at the 64-char provider slug limit. */
export function userInstanceIdForDriver(
  driver: ProviderDriverKind,
  email: string,
): ProviderInstanceId {
  const slug = userSlugForEmail(email);
  const raw = `${driver}-user-${slug}`;
  return ProviderInstanceId.make(raw.slice(0, 64).replace(/-+$/gu, ""));
}

function isInstanceVisibleToSession(input: {
  readonly config: ProviderInstanceConfig | undefined;
  readonly subject: string;
  readonly settings: Pick<
    ServerSettings,
    "sharedEnvironment" | "sharedEnvironmentAllowInteractiveFactorySubscription"
  >;
}): boolean {
  if (!input.settings.sharedEnvironment) return true;
  if (!input.subject.startsWith(USER_SUBJECT_PREFIX)) return true;
  const visibility = input.config?.visibility;
  const ownerSubject = input.config?.ownerSubject;
  if (visibility === "personal" || ownerSubject !== undefined) {
    return ownerSubject === input.subject;
  }
  if (visibility === "factory") {
    return input.settings.sharedEnvironmentAllowInteractiveFactorySubscription;
  }
  return true;
}

/** Filters server provider snapshots down to what `subject` may see on a shared server. */
export function filterProvidersForSession(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly providerInstances: ProviderInstanceConfigMap;
  readonly subject: string;
  readonly settings: Pick<
    ServerSettings,
    "sharedEnvironment" | "sharedEnvironmentAllowInteractiveFactorySubscription"
  >;
}): ReadonlyArray<ServerProvider> {
  if (!input.settings.sharedEnvironment || !input.subject.startsWith(USER_SUBJECT_PREFIX)) {
    return input.providers;
  }
  return input.providers.filter((provider) =>
    isInstanceVisibleToSession({
      config: input.providerInstances[provider.instanceId],
      subject: input.subject,
      settings: input.settings,
    }),
  );
}

export type SessionModelResolution =
  | { readonly _tag: "allow"; readonly modelSelection: ModelSelection }
  | {
      readonly _tag: "remapped";
      readonly modelSelection: ModelSelection;
      readonly fromInstanceId: ProviderInstanceId;
    }
  | {
      readonly _tag: "auth_required";
      readonly instanceId: ProviderInstanceId;
      readonly driver: ProviderDriverKind;
      readonly displayName: string;
    }
  | {
      readonly _tag: "forbidden";
      readonly detail: string;
    };

/** Remaps another user's personal or reserved factory instance onto the caller's own driver instance. */
export function resolveModelSelectionForSession(input: {
  readonly requested: ModelSelection;
  readonly subject: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: Pick<
    ServerSettings,
    | "sharedEnvironment"
    | "sharedEnvironmentAllowInteractiveFactorySubscription"
    | "providerInstances"
  >;
}): SessionModelResolution {
  if (!input.settings.sharedEnvironment || !input.subject.startsWith(USER_SUBJECT_PREFIX)) {
    return { _tag: "allow", modelSelection: input.requested };
  }
  const email = emailFromUserSubject(input.subject);
  if (email === null) {
    return { _tag: "allow", modelSelection: input.requested };
  }

  const byId = new Map(input.providers.map((provider) => [provider.instanceId, provider]));
  const requestedConfig = input.settings.providerInstances[input.requested.instanceId];
  const requestedProvider = byId.get(input.requested.instanceId);

  const visible = isInstanceVisibleToSession({
    config: requestedConfig,
    subject: input.subject,
    settings: input.settings,
  });

  if (visible) {
    if (
      requestedConfig?.ownerSubject === input.subject &&
      requestedProvider !== undefined &&
      requestedProvider.auth.status === "unauthenticated"
    ) {
      return {
        _tag: "auth_required",
        instanceId: requestedProvider.instanceId,
        driver: requestedProvider.driver,
        displayName: requestedProvider.displayName ?? requestedProvider.instanceId,
      };
    }
    return { _tag: "allow", modelSelection: input.requested };
  }

  // Target instance belongs to another user or the reserved factory pool: remap to this user's own
  // instance for the same driver so engineers can seamlessly collaborate on shared threads.
  const driver = requestedConfig?.driver ?? requestedProvider?.driver;
  if (driver === undefined) {
    return {
      _tag: "forbidden",
      detail: "That provider subscription belongs to another user or the Software Factory.",
    };
  }

  const ownEntry = Object.entries(input.settings.providerInstances).find(
    ([, cfg]) => cfg.driver === driver && cfg.ownerSubject === input.subject,
  );
  const ownInstanceId =
    ownEntry !== undefined
      ? ProviderInstanceId.make(ownEntry[0])
      : userInstanceIdForDriver(driver, email);
  const ownProvider = byId.get(ownInstanceId);

  if (ownProvider === undefined) {
    return {
      _tag: "forbidden",
      detail: `Your personal ${driver} subscription is not configured on this shared server yet.`,
    };
  }
  if (ownProvider.auth.status === "unauthenticated") {
    return {
      _tag: "auth_required",
      instanceId: ownProvider.instanceId,
      driver: ownProvider.driver,
      displayName: ownProvider.displayName ?? ownProvider.instanceId,
    };
  }

  return {
    _tag: "remapped",
    fromInstanceId: input.requested.instanceId,
    modelSelection: {
      ...input.requested,
      instanceId: ownInstanceId,
    },
  };
}
