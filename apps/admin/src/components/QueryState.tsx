import { CircleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";

import { errorMessage } from "../lib/adminApi";
import { Alert } from "./ui/alert";
import { Button } from "./ui/button";
import { TableSkeleton } from "./ui/skeleton";

export function ErrorNotice({
  error,
  onRetry,
}: {
  readonly error: unknown;
  readonly onRetry?: () => void;
}) {
  return (
    <Alert role="alert" tone="error" className="flex items-center gap-2">
      <CircleAlertIcon aria-hidden className="size-4 shrink-0" />
      <p className="min-w-0 flex-1">{errorMessage(error)}</p>
      {onRetry && (
        <Button size="sm" onClick={onRetry}>
          Try again
        </Button>
      )}
    </Alert>
  );
}

/** Rows already on screen stay there when a refresh fails, under the reason. */
export function QueryState<Data>({
  query,
  children,
}: {
  readonly query: {
    readonly data: Data | undefined;
    readonly error: unknown;
    readonly refetch: () => unknown;
  };
  readonly children: (data: Data) => ReactNode;
}) {
  const { data, error, refetch } = query;
  if (error === null && data === undefined) {
    return (
      <div className="relative">
        <span role="status" className="sr-only">
          Loading…
        </span>
        <TableSkeleton />
      </div>
    );
  }
  return (
    <>
      {error !== null && <ErrorNotice error={error} onRetry={() => void refetch()} />}
      {data !== undefined && children(data)}
    </>
  );
}
