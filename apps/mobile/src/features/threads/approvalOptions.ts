import type { ProviderApprovalOption } from "@t3tools/contracts/providerPolicy";

/**
 * Splits approval options into primary approval buttons (rendered 2-up when there are two)
 * and the decline option (docked inline with the "Tell it what to do instead" input).
 */
export function partitionApprovalOptions(options: ReadonlyArray<ProviderApprovalOption>): {
  readonly approveOptions: ReadonlyArray<ProviderApprovalOption>;
  readonly declineOption: ProviderApprovalOption | null;
} {
  const declineOption = options.find((option) => option.decision === "decline") ?? null;
  const approveOptions = declineOption
    ? options.filter((option) => option.decision !== "decline")
    : options;
  return { approveOptions, declineOption };
}

export function resolveApprovalOptionTone(
  option: ProviderApprovalOption,
  approveCount: number,
): "primary" | "secondary" | "danger" {
  if (option.decision === "decline") return "danger";
  if (approveCount === 2 && option.decision === "acceptForSession") return "primary";
  if (approveCount === 2 && option.decision === "accept") return "secondary";
  return option.decision === "accept" ? "primary" : "secondary";
}
