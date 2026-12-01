import type { EnvironmentId, LabServantOutputTarget } from "@t3tools/contracts";
import { T } from "gt-react";

import { useEnvironmentQuery } from "../../../state/query";
import { labservantOutput } from "../labservantState";
import { labservantPlainOutput } from "./labservantEnvironment.logic";

/** Command output, streamed only while this is mounted (an expanded step or dev stack). */
export function LabServantOutput(props: {
  readonly environmentId: EnvironmentId;
  readonly target: LabServantOutputTarget;
}) {
  const output = useEnvironmentQuery(
    labservantOutput({ environmentId: props.environmentId, input: props.target }),
  );
  if (output.error !== null) {
    return <p className="px-2 text-destructive-foreground text-xs">{output.error}</p>;
  }
  return (
    <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted/50 px-2 py-1.5 font-mono text-2xs text-muted-foreground">
      {output.data === null ? (
        <T>Waiting for output…</T>
      ) : output.data === "" ? (
        <T>No output yet.</T>
      ) : (
        labservantPlainOutput(output.data)
      )}
    </pre>
  );
}
