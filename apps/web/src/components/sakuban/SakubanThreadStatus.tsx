import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { formatModelSlugName } from "@t3tools/shared/model";
import { msg, useMessages } from "gt-react";

import { cn } from "~/lib/utils";
import { providersIgnoringCheckedAtAtom } from "~/state/server";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { resolveThreadStatusPill, type ThreadStatusPill } from "../Sidebar.logic";

const RESTING_LOOK = {
  colorClass: "text-muted-foreground",
  dotClass: "bg-muted-foreground/50",
  pulse: false,
} as const;

/** The sidebar's status, and a resting one for the threads the sidebar leaves unmarked. */
function resolveSakubanThreadStatus(thread: EnvironmentThreadShell): ThreadStatusPill {
  const pill = resolveThreadStatusPill({ thread });
  if (pill !== null) return pill;
  switch (thread.latestRun?.status) {
    case "completed":
      return { ...RESTING_LOOK, label: msg("Done") };
    case "interrupted":
    case "cancelled":
      return { ...RESTING_LOOK, label: msg("Stopped") };
    default:
      return { ...RESTING_LOOK, label: msg("Idle") };
  }
}

export function SakubanThreadDot({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const status = resolveSakubanThreadStatus(thread);
  return (
    <span
      aria-hidden
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        status.dotClass,
        status.pulse && "motion-safe:animate-status-pulse",
      )}
    />
  );
}

export function SakubanThreadStatusLabel({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const m = useMessages();
  const status = resolveSakubanThreadStatus(thread);
  return <span className={cn("shrink-0 text-xs", status.colorClass)}>{m(status.label)}</span>;
}

/** The model's short name as the sidebar shows it. */
export function useThreadModelLabel(thread: EnvironmentThreadShell): string {
  const instanceId = thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(thread.environmentId));
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  const model = provider?.models.find((entry) => entry.slug === thread.modelSelection.model);
  return model
    ? getTriggerDisplayModelName(model, provider?.driver)
    : formatModelSlugName(thread.modelSelection.model);
}
