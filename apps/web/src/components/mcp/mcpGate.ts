/** What stands between the user and the wizard's steps. Only `open` lets them go on. */
export type McpGate =
  | { readonly kind: "disconnected" }
  | { readonly kind: "checking" }
  | { readonly kind: "update" }
  /** Apps sign in over https or loopback only, and no saved address is either. */
  | { readonly kind: "no-address" }
  | { readonly kind: "open"; readonly mcpUrl: string };

export function resolveMcpGate(input: {
  readonly connected: boolean;
  /** The environment's `mcpApprovalCodes` capability; undefined until its config loads. */
  readonly approvalCodes: boolean | undefined;
  readonly mcpUrl: string | null;
}): McpGate {
  if (!input.connected) return { kind: "disconnected" };
  if (input.approvalCodes === undefined) return { kind: "checking" };
  if (!input.approvalCodes) return { kind: "update" };
  return input.mcpUrl === null ? { kind: "no-address" } : { kind: "open", mcpUrl: input.mcpUrl };
}
