import type { UsageHostChoice } from "@t3tools/contracts";
import { T, Var } from "gt-react";

export function UsageHostNotice({
  choice,
  reason,
}: {
  readonly choice: UsageHostChoice | null;
  readonly reason: "unreachable" | "unreadable" | null;
}) {
  if (!choice?.environmentId) return null;
  const mac = choice.label ?? choice.environmentId;
  return (
    <p className="text-xs text-muted-foreground">
      {reason === "unreachable" ? (
        <T>
          Usage host <Var>{mac}</Var> is not connected from this device. Showing other connected
          Macs.
        </T>
      ) : reason === "unreadable" ? (
        <T>
          Usage host <Var>{mac}</Var> has no readable hub accounts. Showing other connected Macs.
        </T>
      ) : (
        <T>
          Read by <Var>{mac}</Var>
        </T>
      )}
    </p>
  );
}
