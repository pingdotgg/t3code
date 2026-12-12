import { useAtomValue } from "@effect/atom-react";
import { refereeOverview } from "@t3tools/client-runtime/state/referee";
import { worstHostPressureLevel, type EnvironmentId } from "@t3tools/contracts";
import { useGT, plural, part } from "gt-react";
import { ServerIcon, TriangleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

import { refereeStatusAtomFamily } from "../../../rpc/referee";
import { useServerConfigs } from "../../../state/entities";
import { environmentPresentations } from "../../../state/presentation";
import { serverEnvironment } from "../../../state/server";
import { useRefereeModeLabel } from "../refereeCopy";

const GiB = 1024 ** 3;

export interface LinePart {
  readonly key: string;
  readonly node: ReactNode;
}

/**
 * Parts joined by "·" that wrap only between parts. Each part carries its own leading dot and the
 * list sits one dot-width left of its clipped box, so the dot starting each line is cut off
 * instead of a dot dangling at the end of the line above.
 */
export function PartsLine({ parts }: { readonly parts: ReadonlyArray<LinePart> }) {
  return (
    <span className="block min-w-0 overflow-hidden">
      <span className="-ms-3 flex flex-wrap">
        {parts.map((part) => (
          <span key={part.key} data-line-part={part.key} className="flex min-w-0">
            <span aria-hidden className="w-3 shrink-0 text-center">
              ·
            </span>
            <span className="min-w-0 wrap-anywhere">{part.node}</span>
          </span>
        ))}
      </span>
    </span>
  );
}

/** The machine a pair runs on and how loaded it is, one line under the seats. */
export function PairLoadFooter({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const modeLabel = useRefereeModeLabel();
  const presentationsAtom = environmentPresentations.presentationsAtom;
  const machine = useAtomValue(
    presentationsAtom,
    (presentations) => presentations.get(environmentId)?.entry.target.label ?? null,
  );
  const connected = useAtomValue(
    presentationsAtom,
    (presentations) => presentations.get(environmentId)?.connection.phase === "connected",
  );
  const onMac = useAtomValue(
    presentationsAtom,
    (presentations) =>
      presentations.get(environmentId)?.serverConfig?.environment.platform.os === "darwin",
  );
  const pressure = useServerConfigs().get(environmentId)?.hostPressure;
  const resources = useAtomValue(serverEnvironment.liveHostResources({ environmentId, input: {} }));
  const refereeResult = useAtomValue(refereeStatusAtomFamily({ environmentId, input: {} }));

  const sample = connected && resources._tag === "Success" ? resources.value : null;
  const referee =
    connected && refereeResult._tag === "Success" && refereeResult.value.status === "present"
      ? refereeResult.value
      : null;
  const overview = referee === null ? null : refereeOverview(referee);
  const queued = referee !== null && referee.queuedCount > 0;
  const pressed =
    connected && pressure !== undefined && worstHostPressureLevel(pressure) !== "none";
  const warning = queued || pressed;

  const head = overview?.head ?? null;
  const ahead = head === null ? 0 : head.position - 1;
  const gate = head?.kind === "gate";
  const activity =
    head !== null
      ? ahead <= 0
        ? gate
          ? gt`Gate queued, next in line`
          : gt`Job queued, next in line`
        : gate
          ? gt`Gate queued behind ${plural({ count: ahead }, { one: part`${{ count: ahead }} job`, other: part`${{ count: ahead }} jobs` })}`
          : gt`Job queued behind ${plural({ count: ahead }, { one: part`${{ count: ahead }} job`, other: part`${{ count: ahead }} jobs` })}`
      : overview?.runningLabelKind === "gates"
        ? gt`${plural({ count: referee?.runningCount ?? 0 }, { one: part`${{ count: referee?.runningCount ?? 0 }} gate running`, other: part`${{ count: referee?.runningCount ?? 0 }} gates running` })}`
        : overview?.runningLabelKind === "jobs"
          ? gt`${plural({ count: referee?.runningCount ?? 0 }, { one: part`${{ count: referee?.runningCount ?? 0 }} job running`, other: part`${{ count: referee?.runningCount ?? 0 }} jobs running` })}`
          : null;

  const parts: Array<LinePart> = [];
  if (machine !== null && machine !== "") parts.push({ key: "machine", node: machine });
  if (connected) {
    if (onMac) parts.push({ key: "sleep", node: gt`Stops when this Mac sleeps` });
    if (referee !== null) parts.push({ key: "mode", node: modeLabel(referee.mode) });
    if (sample !== null && sample.cpuUtilization !== null) {
      const percent = Math.round(Math.max(0, Math.min(1, sample.cpuUtilization)) * 100);
      parts.push({ key: "cpu", node: gt`CPU ${{ percent }}%` });
    }
    if (sample !== null && sample.totalMemoryBytes > 0) {
      parts.push({
        key: "memory",
        node: gt`${{ used: Math.round((sample.totalMemoryBytes - sample.availableMemoryBytes) / GiB) }} of ${{ total: Math.round(sample.totalMemoryBytes / GiB) }} GB`,
      });
    }
    if (activity !== null) parts.push({ key: "activity", node: activity });
  }

  return (
    <div
      data-pair-load-footer=""
      data-tone={warning ? "warning" : "muted"}
      className={cn(
        "mt-1 flex min-w-0 items-start gap-1.5 border-t border-border/60 px-2 pt-1.5 pb-0.5 text-2xs tabular-nums",
        warning ? "text-warning-foreground" : "text-muted-foreground",
      )}
    >
      {warning ? (
        <TriangleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
      ) : (
        <ServerIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
      )}
      <span className="min-w-0 flex-1">
        <PartsLine parts={parts} />
      </span>
    </div>
  );
}
