export const LIMIT_RECOVERY_ARM_ID_PREFIX = "limit-arm:";
export const LIMIT_RECOVERY_RETRY_ARM_ID_PREFIX = "command:fixture:usage-limit-recovery:retry-arm:";
export const LIMIT_RECOVERY_RECONCILE_ID_PREFIX = "command:runtime-reconcile:";
export const LIMIT_RECOVERY_RESUME_ID_PREFIX = "limit-resume:";

export function explicitlyRequested(recovery: {
  readonly explicitResume?: boolean | undefined;
  readonly requestId?: string | undefined;
}) {
  if (recovery.explicitResume !== undefined) return recovery.explicitResume;
  const id = recovery.requestId ?? "";
  return ![
    LIMIT_RECOVERY_ARM_ID_PREFIX,
    LIMIT_RECOVERY_RETRY_ARM_ID_PREFIX,
    LIMIT_RECOVERY_RECONCILE_ID_PREFIX,
    LIMIT_RECOVERY_RESUME_ID_PREFIX,
  ].some((prefix) => id.startsWith(prefix));
}
