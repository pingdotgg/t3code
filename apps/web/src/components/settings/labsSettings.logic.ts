export function formatWorkflowsMixedStatus(
  environments: readonly { readonly label: string; readonly enabled: boolean }[],
  format: (enabled: boolean, label: string) => string,
): string {
  return environments.map(({ enabled, label }) => format(enabled, label)).join(" · ");
}
