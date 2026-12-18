import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { GroupedBranchIssuesPanel } from "./GroupedBranchIssuesPanel";

export function BranchIssuesPanel({
  cwd,
  ...props
}: {
  environmentId: EnvironmentId;
  cwd: string;
  separate?: boolean;
  creationControl?: ReactNode;
  projectId?: ProjectId | undefined;
  threadId?: ThreadId | undefined;
}) {
  return <GroupedBranchIssuesPanel {...props} cwds={[cwd]} currentCwd={cwd} />;
}
