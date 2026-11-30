import { KIN_RETIRED_APPROVAL_NOTICE } from "@t3tools/client-runtime/kin/kinApprovalPresentation";

export function ApproveOnPhone() {
  return <p className="text-xs font-medium text-muted-foreground">{KIN_RETIRED_APPROVAL_NOTICE}</p>;
}
