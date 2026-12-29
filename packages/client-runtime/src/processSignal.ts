// Matches the refusal text of `ProcessDiagnostics.signal` on the server; older servers send the first form.
export function isStaleProcessSignalMessage(message: string | undefined): boolean {
  return (
    message?.includes("not a live descendant") === true ||
    message?.includes("no longer matches the selected process identity") === true
  );
}
