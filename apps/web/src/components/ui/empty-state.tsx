/**
 * EmptyState: a ready-made "nothing here yet" block with an icon, title, description and up to
 * two actions. It is a thin preset over the `Empty` primitives; the size maps to `Empty`'s sizes.
 */
import type { ReactNode } from "react";

import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "./empty";

export interface EmptyStateProps {
  readonly icon?: ReactNode;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly primaryAction?: ReactNode;
  readonly secondaryAction?: ReactNode;
  readonly size?: "compact" | "default" | "hero";
}

export function EmptyState({
  icon,
  title,
  description,
  primaryAction,
  secondaryAction,
  size = "default",
}: EmptyStateProps) {
  return (
    <Empty size={size} data-slot="empty-state">
      <EmptyHeader>
        {icon ? <EmptyMedia variant="icon">{icon}</EmptyMedia> : null}
        <EmptyTitle>{title}</EmptyTitle>
        {description ? <EmptyDescription>{description}</EmptyDescription> : null}
      </EmptyHeader>
      {primaryAction || secondaryAction ? (
        <EmptyContent>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {primaryAction}
            {secondaryAction}
          </div>
        </EmptyContent>
      ) : null}
    </Empty>
  );
}
