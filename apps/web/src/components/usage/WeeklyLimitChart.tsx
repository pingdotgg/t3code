import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import { formatDateTimeShort } from "@t3tools/shared/usageFormat";
import { weeklyLimitPlot, type weeklyLimitMembers } from "@t3tools/shared/usageLimits";
import { useGT, useLocale } from "gt-react";
import { useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { resolveHour12 } from "../../timestampFormat";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

const GRID = [100, 75, 50, 25, 0];
const WIDTH = 640;
const HEIGHT = 144;
const INSET = 5;

export function WeeklyLimitChart({
  members,
  color,
}: {
  readonly members: ReturnType<typeof weeklyLimitMembers>;
  readonly color: string;
}) {
  const gt = useGT();
  const [account, setAccount] = useState<string | null>(null);
  const options = members.map((member, index) => ({
    ...member,
    name: member.account.displayName ?? gt("Account {number}", { number: index + 1 }),
  }));
  const selected = options.find((member) => member.account.key === account) ?? options[0];
  if (!selected) return null;
  return (
    <div className="min-w-0 space-y-2">
      {options.length > 1 && (
        <Select
          value={selected.account.key}
          onValueChange={setAccount}
          items={options.map((member) => ({ value: member.account.key, label: member.name }))}
        >
          <SelectTrigger size="sm" aria-label={gt("Usage limit account")}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {options.map((member) => (
              <SelectItem key={member.account.key} value={member.account.key}>
                {member.name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      )}
      <WeeklyLimitPlot member={selected} color={color} />
    </div>
  );
}

function WeeklyLimitPlot({
  member,
  color,
}: {
  readonly member: ReturnType<typeof weeklyLimitMembers>[number];
  readonly color: string;
}) {
  const gt = useGT();
  const locale = useLocale();
  const hour12 = usePrimarySettings((settings) => resolveHour12(settings.timestampFormat));
  const { cycle, account, window } = member;
  const history = account.history;
  const ready = useAtomValue(environmentPresentations.presentationsAtom, (presentations) => {
    const presentation = history && presentations.get(history.environmentId);
    return (
      presentation?.connection.phase === "connected" &&
      presentation.serverConfig?.environment.capabilities.usageLimitHistory === true
    );
  });
  const allowed = useEnvironmentScope(history?.environmentId ?? null, AuthOrchestrationReadScope);
  const reads = useEnvironmentQuery(
    ready && allowed && history
      ? serverEnvironment.usageLimitHistory({
          environmentId: history.environmentId,
          input: { target: history.target, windowId: window.id, resetsAt: cycle.resetsAt },
        })
      : null,
  );
  const plot = weeklyLimitPlot(member, reads.data ?? []);
  const x = (share: number) => INSET + share * (WIDTH - 2 * INSET);
  const y = (share: number) => INSET + (1 - share) * (HEIGHT - 2 * INSET);
  const linePoints = plot.points.map((point) => `${x(point.x)},${y(point.y)}`).join(" ");
  const first = plot.points[0];
  const last = plot.points.at(-1);
  const areaPoints =
    first && last && plot.points.length > 1
      ? `${x(first.x)},${y(0)} ${linePoints} ${x(last.x)},${y(0)}`
      : null;
  const stamp = (time: number) =>
    formatDateTimeShort(new Date(time).toISOString(), undefined, hour12, locale);
  const summary = gt("{used}% used · {expected}% expected", {
    used: plot.used,
    expected: plot.expected,
  });
  return (
    <figure className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-1 text-xs">
        <span className="font-medium">{summary}</span>
        <span className="text-muted-foreground">
          {gt("Last reading {time}", { time: stamp(cycle.at) })}
        </span>
      </div>
      <div className="flex gap-2">
        <div
          className="flex h-36 flex-col justify-between text-end text-2xs text-muted-foreground tabular-nums"
          aria-hidden
        >
          {GRID.map((value) => (
            <span key={value}>{value}%</span>
          ))}
        </div>
        <svg
          className="h-36 min-w-0 flex-1"
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={summary}
        >
          {areaPoints && <polygon points={areaPoints} fill={color} fillOpacity={0.12} />}
          {GRID.map((value) => (
            <line
              key={value}
              x1={x(0)}
              y1={y(value / 100)}
              x2={x(1)}
              y2={y(value / 100)}
              stroke="currentColor"
              className="text-border"
              vectorEffect="non-scaling-stroke"
            />
          ))}
          <line
            x1={x(0)}
            y1={y(0)}
            x2={x(1)}
            y2={y(1)}
            stroke="currentColor"
            className="text-muted-foreground"
            strokeDasharray="4 4"
            vectorEffect="non-scaling-stroke"
          />
          {areaPoints && (
            <polyline
              points={linePoints}
              stroke={color}
              strokeWidth="2"
              fill="none"
              vectorEffect="non-scaling-stroke"
            />
          )}
          {plot.readings.map((point) => (
            <circle
              key={point.at}
              cx={x(point.x)}
              cy={y(point.y)}
              r="1.4"
              fill={color}
              stroke={color}
              strokeWidth="1.5"
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </svg>
      </div>
      <div className="flex flex-wrap justify-between gap-1 text-2xs text-muted-foreground">
        <span>{gt("Starts {time}", { time: stamp(cycle.start) })}</span>
        <span>{gt("Resets {resetsAt}", { resetsAt: stamp(cycle.end) })}</span>
      </div>
      <figcaption className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span className="w-4 border-t-2" style={{ borderColor: color }} aria-hidden />
          {gt("Observed usage")}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-4 border-t border-dashed border-muted-foreground" aria-hidden />
          {gt("Expected pace")}
        </span>
      </figcaption>
      {reads.error && (
        <p className="text-xs text-muted-foreground">
          {gt("Earlier limit readings are unavailable.")}
        </p>
      )}
    </figure>
  );
}
