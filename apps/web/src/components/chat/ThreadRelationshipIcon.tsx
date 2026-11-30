import type { ProviderDriverKind, ServerProvider } from "@t3tools/contracts";
import { msg } from "gt-react";
import { BotIcon, type LucideIcon } from "lucide-react";
import { m, type MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import {
  hasInstanceBadge,
  shouldShowInstanceBadge,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

// Matches the sidebar status pills so a remote child's approval or input state reads the same.
function threadRelationshipStatusDotClass(status: string | null): string {
  if (
    status === "running" ||
    status === "in_progress" ||
    status === "pending" ||
    status === "waiting"
  ) {
    return "bg-info";
  }
  if (status === "failed" || status === "error") return "bg-destructive";
  if (status === "completed") return "bg-success";
  if (status === "approval") return "bg-amber-500 dark:bg-amber-300/90";
  if (status === "input") return "bg-indigo-500 dark:bg-indigo-300/90";
  return "bg-muted-foreground/45";
}

export function threadRelationshipStatusLabel(
  status: string | null,
  resolve: MessageResolver = m,
): string {
  switch (status) {
    case "preparing":
    case "starting":
      return resolve(msg("Starting", { $context: "agent status" }));
    case "running":
    case "in_progress":
      return resolve(msg("Running", { $context: "agent status" }));
    case "pending":
    case "queued":
      return resolve(msg("Queued", { $context: "agent status" }));
    case "approval":
      return resolve(msg("Approval", { $context: "thread status: needs approval" }));
    case "input":
      return resolve(msg("Input", { $context: "thread status: needs user input" }));
    case "waiting":
    case "blocked":
      return resolve(msg("Waiting", { $context: "agent status" }));
    case "completed":
      return resolve(msg("Done", { $context: "agent status" }));
    case "failed":
    case "error":
      return resolve(msg("Failed", { $context: "agent status" }));
    case "cancelled":
    case "interrupted":
      return resolve(msg("Stopped", { $context: "agent status" }));
    case "rolled_back":
      return resolve(msg("Reverted", { $context: "agent status" }));
    case "resolved_native":
      return resolve(msg("Resolved (native)", { $context: "agent status" }));
    case "resolved_portable":
      return resolve(msg("Resolved (portable)", { $context: "agent status" }));
    case "consumed":
      return resolve(msg("Consumed", { $context: "agent status" }));
    case "superseded":
      return resolve(msg("Superseded", { $context: "agent status" }));
    case "idle":
      return resolve(msg("Idle", { $context: "agent status" }));
    default:
      return resolve(msg("Unknown", { $context: "agent status" }));
  }
}

export function ThreadRelationshipIcon({
  driver,
  provider,
  providerEntries = [],
  anyInstanceBadge = hasInstanceBadge(providerEntries),
  status,
  fallbackIcon: FallbackIcon = BotIcon,
}: {
  driver?: ProviderDriverKind | undefined;
  provider?: ServerProvider | undefined;
  providerEntries?: ReadonlyArray<ProviderInstanceEntry>;
  /** For rows that can't take `providerEntries` but sit in the same list as rows that do. */
  anyInstanceBadge?: boolean;
  status: string | null;
  fallbackIcon?: LucideIcon;
}) {
  const iconClassName = "size-4 shrink-0 text-muted-foreground";
  const entry = driver
    ? providerEntries.find((candidate) => candidate.instanceId === provider?.instanceId)
    : undefined;
  const showInstanceBadge = entry !== undefined && shouldShowInstanceBadge(entry, providerEntries);
  return (
    <span className="relative inline-flex size-4 shrink-0 items-center justify-center">
      {driver ? (
        <ProviderInstanceIcon
          driverKind={driver}
          displayName={entry?.displayName ?? provider?.displayName ?? driver}
          accentColor={entry?.accentColor}
          acpRegistryAgentId={entry?.acpRegistryAgentId}
          acpRegistryIconUrl={entry?.acpRegistryIconUrl ?? provider?.iconUrl}
          showBadge={showInstanceBadge}
          size="compact"
          iconClassName={iconClassName}
          className="z-auto"
        />
      ) : (
        <FallbackIcon className={iconClassName} />
      )}
      <span
        className={cn(
          "absolute -right-1 size-2 rounded-full border-2 border-card",
          anyInstanceBadge ? "-top-1" : "-bottom-1",
          threadRelationshipStatusDotClass(status),
        )}
        aria-hidden="true"
      />
    </span>
  );
}
