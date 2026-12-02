import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  type AuthEnvironmentScope,
  type IdleWakeScheduleInput,
} from "@t3tools/contracts";

/** Whether a wake fires shows whether its guard file exists, so naming one reads the host. */
export const requiredIdleWakeScopes = (payload: unknown): ReadonlyArray<AuthEnvironmentScope> =>
  (payload as IdleWakeScheduleInput).guardPath === undefined
    ? [AuthOrchestrationOperateScope]
    : [AuthOrchestrationOperateScope, AuthFilesystemReadScope];
