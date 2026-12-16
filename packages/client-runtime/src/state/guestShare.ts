import {
  guestSharePermission,
  managedCapabilityDenial,
  type ExecutionEnvironmentCapabilities,
  type GuestSharePermission,
  type ThreadGuestShare,
  type ServerConfig,
} from "@t3tools/contracts";

import { type M, msg, mSource } from "gt-i18n";

export const guestLinksDescription = msg(
  "Share one thread through T3 Connect for viewing, messaging, or full thread access. Turning this off blocks existing links until you turn it back on.",
);
export const guestShareNotice = msg(
  "The guest can see this thread, including command output and the agent's reasoning.",
);
export const guestPermissionLabels = {
  view: msg("View only"),
  approval: msg("Require approval"),
  trusted: msg("Trusted guest"),
  full: msg("Full access"),
};
export const guestPermissionDescriptions = {
  view: msg("The guest can follow the thread but can’t send messages."),
  approval: msg("You approve each message before it reaches the agent."),
  trusted: msg("Messages go directly to the agent with this thread’s permissions."),
  full: msg(
    "Send messages directly, answer approvals and questions, view file diffs, and change thread controls.",
  ),
};

export function guestLinkLifetime(expiresAt: string | null | undefined) {
  if (expiresAt === undefined) return msg("The link works once.");
  if (expiresAt === null)
    return msg("The link works once and stays active until you stop sharing.");
  const expiry = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(Date.parse(expiresAt));
  return msg`The link works once and expires on ${{ expiry }}.`;
}

export const guestFullAccessWarning = msg(
  "This guest can send messages directly, answer approvals and questions, view diffs, and change controls with this thread’s permissions.",
);

export function activeGuestShareLabel(share: ThreadGuestShare, resolve: M = mSource): string {
  const status =
    share.guestName === null
      ? resolve(msg("Guest link active"))
      : resolve(msg`${{ guestName: share.guestName }} is a guest`);
  const permission = guestSharePermission(share);
  return permission === "approval"
    ? status
    : `${status} · ${resolve(guestPermissionLabels[permission])}`;
}

const approvalOnly = ["approval"] as const;
const withoutDirectSends = ["view", "approval"] as const;
const withDirectSends = ["view", "approval", "trusted"] as const;
const allPermissions = [...withDirectSends, "full"] as const;

export function guestSharePermissions(
  supportsPermissions: boolean | undefined,
  canOperate: boolean,
  options?: { readonly supportsFull?: boolean; readonly canReadFiles?: boolean },
): readonly GuestSharePermission[] {
  if (!supportsPermissions) return approvalOnly;
  if (!canOperate) return withoutDirectSends;
  return options?.supportsFull && options.canReadFiles ? allPermissions : withDirectSends;
}

export function guestSharePermissionOptions(
  capabilities: ExecutionEnvironmentCapabilities | undefined,
  canOperate: boolean,
  canReadFiles: boolean,
) {
  const supportsFull = capabilities?.guestShareFullAccess === true;
  const permissions = guestSharePermissions(capabilities?.guestSharePermissions, canOperate, {
    supportsFull,
    canReadFiles,
  });
  const fullDisabled =
    capabilities?.guestSharePermissions && supportsFull && !permissions.includes("full");
  return {
    permissions,
    linkLifetime: guestLinkLifetime(supportsFull ? null : undefined),
    options: fullDisabled ? [...permissions, "full" as const] : permissions,
    fullAccessDenial: fullDisabled
      ? msg("Full access requires permission to run the agent and read files.")
      : null,
  };
}

/**
 * Whether an environment offers "Share with guest": the user may create links there, and its
 * Guest links beta is on (Settings > Labs). The server refuses links while the beta is off.
 * Guests arrive through T3 Connect, so a policy that turns Connect off hides sharing too.
 */
export function canShareWithGuest(
  permitted: boolean,
  config:
    | {
        readonly settings: Pick<ServerConfig["settings"], "guestSharingEnabled">;
        readonly managedPolicy?: ServerConfig["managedPolicy"];
      }
    | undefined,
) {
  return (
    permitted &&
    config?.settings.guestSharingEnabled === true &&
    managedCapabilityDenial(config.managedPolicy, "connect") === undefined
  );
}
