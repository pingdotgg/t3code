import { WorkflowIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";

export function WorkflowsEmpty({
  title,
  description,
  media,
}: {
  readonly title: string;
  readonly description: ReactNode;
  /** Replaces the icon tile. */
  readonly media?: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-6">
      <Empty>
        <EmptyHeader>
          {media === undefined ? (
            <EmptyMedia variant="icon">
              <WorkflowIcon />
            </EmptyMedia>
          ) : (
            <EmptyMedia>{media}</EmptyMedia>
          )}
          <EmptyTitle>{title}</EmptyTitle>
          <EmptyDescription>{description}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    </div>
  );
}
