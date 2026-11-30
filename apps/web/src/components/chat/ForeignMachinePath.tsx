import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useEnvironment } from "../../state/environments";

/** A path on a machine this client can't open it on: plain text that says where it lives. */
export function ForeignMachinePath({
  path,
  environmentId,
}: {
  path: string;
  environmentId: EnvironmentId | null;
}) {
  const gt = useGT();
  const machine = useEnvironment(environmentId)?.label ?? null;
  return (
    <span>
      <code>{path}</code>{" "}
      <span className="text-muted-foreground text-xs">
        {machine === null ? gt("(on another machine)") : gt("(on {machine})", { machine })}
      </span>
    </span>
  );
}
