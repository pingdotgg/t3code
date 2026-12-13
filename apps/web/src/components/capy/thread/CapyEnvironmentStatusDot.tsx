import { connectionStatusTitle } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import { useMessages } from "gt-react";

import { cn } from "~/lib/utils";
import { useEnvironmentPresentation } from "~/state/presentation";
import { connectionPhaseDotClassName } from "../../ConnectionStatusDot";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";

/** The small connection dot after a machine's name in the composer's context chips. */
export function CapyEnvironmentStatusDot({ environmentId }: { environmentId: EnvironmentId }) {
  const m = useMessages();
  const { presentation } = useEnvironmentPresentation(environmentId);
  if (presentation === null) return null;
  return (
    <SharedTooltipTrigger
      render={<span className="flex size-4 shrink-0 items-center justify-center" />}
      label={connectionStatusTitle(presentation.connection, m)}
    >
      <span
        aria-hidden
        data-composer-context-control
        className={cn(
          "size-1.5 rounded-full",
          connectionPhaseDotClassName(presentation.connection.phase),
        )}
      />
    </SharedTooltipTrigger>
  );
}
