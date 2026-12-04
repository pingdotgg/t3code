import type { HostAdmissionState, OrchestrationV2AdmissionWait } from "@t3tools/contracts";
import { mFallback, msg, part, plural, type M } from "gt-i18n";

/** Why a queued run waits for the host; counts are omitted when the host's state is unknown. */
export function hostAdmissionWaitReason(
  wait: OrchestrationV2AdmissionWait | undefined,
  admission: HostAdmissionState | undefined,
  resolve: M = mFallback,
): string | null {
  if (wait === "capacity") {
    return admission?.maxRunningTurns
      ? resolve(
          msg`Waiting for a free slot (${{ running: admission.runningTurns }}/${{ max: admission.maxRunningTurns }} running)`,
        )
      : resolve(msg("Waiting for a free slot"));
  }
  if (wait === "host_load") {
    return admission?.pacing === "severe"
      ? resolve(msg("Waiting for the host: memory is critically low"))
      : resolve(msg("Starting turns one at a time while the host is busy"));
  }
  return null;
}

/** Why the host holds new turns right now; the cap comes first, as on the server. */
export function hostAdmissionHoldReason(
  admission: HostAdmissionState,
  resolve: M = mFallback,
): string | null {
  const atCap =
    admission.maxRunningTurns !== null && admission.runningTurns >= admission.maxRunningTurns;
  return hostAdmissionWaitReason(
    atCap ? "capacity" : admission.pacing === null ? undefined : "host_load",
    admission,
    resolve,
  );
}

export function hostAdmissionWaitingLabel(
  admission: HostAdmissionState,
  resolve: M = mFallback,
): string {
  return resolve(
    msg`${plural({ count: admission.waitingTurns }, { one: part`${{ count: admission.waitingTurns }} turn waiting`, other: part`${{ count: admission.waitingTurns }} turns waiting` })}`,
  );
}

/** "2 turns waiting · 4/4 running" */
export function hostAdmissionSummary(
  admission: HostAdmissionState,
  resolve: M = mFallback,
): string {
  return admission.maxRunningTurns === null
    ? resolve(
        msg`${plural({ count: admission.waitingTurns }, { one: part`${{ count: admission.waitingTurns }} turn waiting`, other: part`${{ count: admission.waitingTurns }} turns waiting` })} · ${{ running: admission.runningTurns }} running`,
      )
    : resolve(
        msg`${plural({ count: admission.waitingTurns }, { one: part`${{ count: admission.waitingTurns }} turn waiting`, other: part`${{ count: admission.waitingTurns }} turns waiting` })} · ${{ running: admission.runningTurns }}/${{ max: admission.maxRunningTurns }} running`,
      );
}

/** "4 running · 2 waiting" */
export function hostAdmissionCounts(admission: HostAdmissionState, resolve: M = mFallback): string {
  return resolve(
    msg`${{ running: admission.runningTurns }} running · ${{ waiting: admission.waitingTurns }} waiting`,
  );
}
