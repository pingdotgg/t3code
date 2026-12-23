import type { ManagedPolicySummary } from "@t3tools/contracts";
import { T, Var } from "gt-react";
import { BuildingIcon } from "lucide-react";
import type { ReactNode } from "react";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/**
 * A control an administrator's policy or this connection's permissions turn off: shown inert, with
 * the reason on hover and focus. Without a reason it renders the control untouched.
 */
export function ManagedControl({
  reason,
  children,
}: {
  reason: string | undefined;
  children: ReactNode;
}) {
  if (reason === undefined) return children;
  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          role="group"
          aria-disabled="true"
          aria-label={reason}
          className="inline-flex rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={reason}
    >
      <span inert className="inline-flex opacity-50">
        {children}
      </span>
    </SharedTooltipTrigger>
  );
}

/** One line of policy text with the building mark, for places a whole feature is managed. */
export function ManagedNotice({ children }: { children: ReactNode }) {
  return (
    <p className="flex items-start gap-2 text-muted-foreground text-xs leading-relaxed">
      <BuildingIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <span>{children}</span>
    </p>
  );
}

/** "This environment is managed by <organization>", linking the support page when there is one. */
export function ManagedByOrganization({ policy }: { policy: ManagedPolicySummary }) {
  return (
    <ManagedNotice>
      <T>
        This environment is managed by <Var>{policy.organization}</Var>.
      </T>
      {policy.supportUrl ? (
        <>
          {" "}
          <a
            href={policy.supportUrl}
            target="_blank"
            rel="noreferrer"
            className="text-foreground underline underline-offset-2"
          >
            <T>Get help</T>
          </a>
        </>
      ) : null}
    </ManagedNotice>
  );
}
