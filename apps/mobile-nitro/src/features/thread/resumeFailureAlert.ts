export function resumeFailureAlertMessage(threadLabel: string, failureMessage: string): string {
  return [threadLabel, failureMessage].join("\n\n");
}
