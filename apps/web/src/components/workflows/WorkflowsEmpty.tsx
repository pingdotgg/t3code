import { WorkflowIcon } from "lucide-react";
import type { ReactNode } from "react";

import { PageEmptyState } from "../PageEmptyState";

export function WorkflowsEmpty({
  icon,
  title,
  description,
  children,
}: {
  readonly icon?: ReactNode;
  readonly title: string;
  readonly description: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <PageEmptyState icon={icon ?? <WorkflowIcon />} title={title} description={description}>
        {children}
      </PageEmptyState>
    </div>
  );
}
