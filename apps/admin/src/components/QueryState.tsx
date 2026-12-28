import { CircleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";

import { errorMessage } from "../lib/adminApi";
import { Button } from "./ui/button";

export function ErrorNotice({
  error,
  onRetry,
}: {
  readonly error: unknown;
  readonly onRetry?: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex items-center gap-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-danger"
    >
      <CircleAlertIcon aria-hidden className="size-4 shrink-0" />
      <p className="min-w-0 flex-1 wrap-break-word">{errorMessage(error)}</p>
      {onRetry && (
        <Button size="sm" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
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
      <p role="status" className="py-8 text-center text-muted-foreground">
        Loading…
      </p>
    );
  }
  return (
    <>
      {error !== null && <ErrorNotice error={error} onRetry={() => void refetch()} />}
      {data !== undefined && children(data)}
    </>
  );
}
