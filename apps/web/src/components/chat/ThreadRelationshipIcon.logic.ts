/**
 * Status dot color for relationship rows; matches the sidebar status pills so a
 * remote child's live approval or input state reads the same in both places.
 */
export function threadRelationshipStatusDotClass(status: string | null): string {
  if (
    status === "running" ||
    status === "in_progress" ||
    status === "pending" ||
    status === "waiting"
  ) {
    return "bg-info";
  }
  if (status === "failed" || status === "error") return "bg-destructive";
  if (status === "completed") return "bg-success";
  if (status === "approval") return "bg-warning";
  if (status === "input") return "bg-indigo-500 dark:bg-indigo-300/90";
  return "bg-muted-foreground/45";
}
