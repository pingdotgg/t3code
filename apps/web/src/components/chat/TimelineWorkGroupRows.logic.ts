import { formatWorkingTimer } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts";
import { m } from "~/i18n/messages";

export function formatWorkingTimerNow(startIso: string, environmentId: EnvironmentId): string {
  return formatWorkingTimer(startIso, environmentId, Date.now(), m);
}
