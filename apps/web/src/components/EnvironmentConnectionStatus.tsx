import { type ConnectionSummary, connectionSummary } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react";

import { textDirection } from "~/textDirection";
import { cn } from "~/lib/utils";
import { type EnvironmentPresentation, useEnvironment } from "~/state/environments";
import { useConnectionDiagnosis } from "./settings/ConnectionDiagnosisDetails";

const DOT_CLASS = {
  connected: "bg-success",
  attention: "bg-warning",
  disconnected: "bg-destructive",
} as const;

interface EnvironmentConnectionStatusProps {
  readonly environmentId: EnvironmentId;
  readonly id?: string;
  /** The dot alone, where a tooltip already says what it means. */
  readonly dotOnly?: boolean;
}

/** A machine's live connection. Renders nothing for a machine this client does not know. */
export function EnvironmentConnectionStatus(props: EnvironmentConnectionStatusProps) {
  const environment = useEnvironment(props.environmentId);
  return environment ? <Status {...props} environment={environment} /> : null;
}

function Status({
  environment,
  id,
  dotOnly = false,
}: EnvironmentConnectionStatusProps & { readonly environment: EnvironmentPresentation }) {
  const m = useMessages();
  const { diagnosis } = useConnectionDiagnosis(environment);
  const summary = connectionSummary(environment.connection, diagnosis?.headline, m);
  return <ConnectionSummaryLine {...summary} id={id} dotOnly={dotOnly} />;
}

export function ConnectionSummaryLine({
  signal,
  text,
  id,
  dotOnly,
}: ConnectionSummary & { id?: string | undefined; dotOnly?: boolean }) {
  const dot = (
    <span
      aria-hidden
      data-connection-signal={signal}
      className={cn("size-1.5 shrink-0 rounded-full", DOT_CLASS[signal])}
    />
  );
  if (dotOnly) return dot;
  return (
    <span
      id={id}
      aria-live="polite"
      className="flex max-w-64 items-baseline gap-1.5 text-wrap text-muted-foreground text-xs"
    >
      <span className="flex h-lh items-center self-start">{dot}</span>
      <span className="min-w-0" dir={textDirection(text)}>
        {text}
      </span>
    </span>
  );
}
