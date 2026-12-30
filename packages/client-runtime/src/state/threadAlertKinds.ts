/** Which thread alerts a device raises. Only when needed keeps finished turns quiet; approvals, questions and failures still alert. */
export function resolveThreadAlertKinds(onlyWhenNeeded: boolean) {
  return {
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: !onlyWhenNeeded,
    notifyOnFailure: true,
  };
}
