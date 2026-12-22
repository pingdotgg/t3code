import type {
  WrappedComparison,
  WrappedModel,
  WrappedSummary,
  WrappedTrend,
  WrappedUnit,
} from "@t3tools/contracts";
import { part, plural, Plural, Select, T, useGT, Var } from "gt-react";
import type { ReactNode } from "react";

import {
  Chart,
  CompareChart,
  FamiliesChart,
  HandoffsChart,
  HoursChart,
  LaunchesChart,
  MainModelChart,
  ModelTurnsChart,
  StartedChart,
  TrendChart,
} from "./charts";
import { useWrappedFormat } from "./format";
import {
  FAMILY_NAMES,
  FamilyIcon,
  ModelName,
  NAMED_FAMILIES,
  type NamedFamily,
  nicknames,
} from "./models";

export function Highlight({ children }: { readonly children: ReactNode }) {
  return <em className="text-(--wrapped-highlight) not-italic">{children}</em>;
}

export function WrappedTitle({ children }: { readonly children: ReactNode }) {
  return (
    <h2 className="font-wrapped text-3xl leading-tight font-medium tracking-tight text-balance @3xl/wrapped:text-5xl @3xl/wrapped:leading-tight @6xl/wrapped:text-6xl @6xl/wrapped:leading-tight">
      {children}
    </h2>
  );
}

export function WrappedLine({ children }: { readonly children: ReactNode }) {
  return (
    <p className="mt-2 text-base text-pretty text-(--wrapped-soft) @3xl/wrapped:mt-4 @3xl/wrapped:text-xl">
      {children}
    </p>
  );
}

function CardLayout({
  title,
  line,
  topPercent,
  caption,
  legend,
  children,
}: {
  readonly title: ReactNode;
  readonly line?: ReactNode;
  readonly topPercent?: number;
  readonly caption: string;
  readonly legend?: ReactNode;
  readonly children: Parameters<typeof Chart>[0]["children"];
}) {
  const format = useWrappedFormat();
  return (
    <div className="grid size-full min-h-0 grid-cols-1 grid-rows-[auto_minmax(0,1fr)] gap-5 @3xl/wrapped:grid-cols-[minmax(0,36fr)_minmax(0,54fr)] @3xl/wrapped:grid-rows-1 @3xl/wrapped:items-center @3xl/wrapped:gap-12 @6xl/wrapped:gap-20">
      <div>
        <WrappedTitle>{title}</WrappedTitle>
        {line ? <WrappedLine>{line}</WrappedLine> : null}
        {topPercent === undefined ? null : (
          <p className="mt-2 font-wrapped text-xl font-medium text-(--wrapped-highlight) @3xl/wrapped:mt-6 @3xl/wrapped:text-3xl">
            <T>
              Top <Var>{format.topPercent(topPercent)}</Var>
            </T>
          </p>
        )}
      </div>
      <figure className="flex h-full max-h-104 min-h-0 min-w-0 flex-col @3xl/wrapped:max-h-140">
        <figcaption className="mb-3 flex flex-wrap justify-between gap-x-5 gap-y-1 text-sm font-medium">
          <span>{caption}</span>
          {legend}
        </figcaption>
        <Chart label={caption}>{children}</Chart>
      </figure>
    </div>
  );
}

const familyModel = (family: NamedFamily): WrappedModel => ({ name: FAMILY_NAMES[family], family });

/** The lab with the most prompts in each period, or null when that is a lab we do not draw. */
function familyLeads(families: NonNullable<WrappedSummary["families"]>) {
  const periods = families.flatMap(({ start, shares }) => {
    if (!shares) return [];
    const lead = NAMED_FAMILIES.reduce((top, family) =>
      shares[family] > shares[top] ? family : top,
    );
    return [{ start, lead: shares.other > shares[lead] ? null : lead }];
  });
  return periods.every(
    (period): period is { start: string; lead: NamedFamily } => period.lead !== null,
  )
    ? periods
    : null;
}

function FamiliesCard({
  families,
  leads,
  unit,
}: {
  readonly families: NonNullable<WrappedSummary["families"]>;
  readonly leads: NonNullable<ReturnType<typeof familyLeads>>;
  readonly unit: WrappedUnit;
}) {
  const gt = useGT();
  const format = useWrappedFormat();
  const moves = leads.filter(
    (period, index) => index > 0 && period.lead !== leads[index - 1]!.lead,
  );
  const first = leads[0]!.lead;
  const [move] = moves;
  // "Claude or Codex", with each language's own word and commas.
  const choice = [...new Set(leads.map((period) => period.lead))].map(familyModel);
  const list = new Intl.ListFormat(format.locale, { type: "disjunction" })
    .formatToParts(choice.map((model) => model.name))
    .map(({ type, value }) =>
      type === "element" ? (
        <ModelName key={value} {...choice.find((model) => model.name === value)!} />
      ) : (
        value
      ),
    );
  const shown = NAMED_FAMILIES.filter((family) =>
    families.some(({ shares }) => shares && shares[family] >= 0.02),
  );
  return (
    <CardLayout
      title={
        moves.length > 2 ? (
          <T>
            <Var>{list}</Var>? You switched{" "}
            <Highlight>
              <Var>{format.count(moves.length)}</Var> times
            </Highlight>
            .
          </T>
        ) : moves.length === 2 ? (
          <T>
            <Var>{list}</Var>? You switched <Highlight>twice</Highlight>.
          </T>
        ) : move ? (
          <T>
            You moved from <Var>{<ModelName {...familyModel(first)} />}</Var> to{" "}
            <Highlight>
              <Var>{<ModelName {...familyModel(move.lead)} />}</Var>
            </Highlight>{" "}
            <Select
              value={unit}
              month={
                <>
                  in <Var>{format.period(move.start, unit)}</Var>
                </>
              }
              week={
                <>
                  the week of <Var>{format.period(move.start, unit)}</Var>
                </>
              }
              day={
                <>
                  on <Var>{format.period(move.start, unit)}</Var>
                </>
              }
            />
            .
          </T>
        ) : (
          <T>
            You used{" "}
            <Highlight>
              <Var>{<ModelName {...familyModel(first)} />}</Var>
            </Highlight>{" "}
            the most <Select value={unit} month="every month" week="every week" day="every day" />.
          </T>
        )
      }
      caption={
        unit === "month"
          ? gt`Your prompts by month`
          : unit === "week"
            ? gt`Your prompts by week`
            : gt`Your prompts by day`
      }
      legend={
        <span className="flex gap-4 font-normal text-(--wrapped-soft)">
          {shown.map((family) => (
            <span key={family} className="flex items-center gap-1.5">
              <FamilyIcon family={family} className="size-4" />
              {FAMILY_NAMES[family]}
            </span>
          ))}
        </span>
      }
    >
      {(size) => <FamiliesChart families={families} unit={unit} format={format} size={size} />}
    </CardLayout>
  );
}

function MainModelCard({
  mainModel,
}: {
  readonly mainModel: NonNullable<WrappedSummary["mainModel"]>;
}) {
  const gt = useGT();
  const format = useWrappedFormat();
  const [first, second] = mainModel.ranking;
  if (!first || !second) return null;
  return (
    <CardLayout
      title={
        <T>
          <Highlight>
            <Var>{<ModelName {...first.model} />}</Var>
          </Highlight>{" "}
          was your main model for <Var>{format.count(first.days)}</Var>{" "}
          <Plural n={first.days} one="day">
            days
          </Plural>
          .
        </T>
      }
      line={
        first.days === second.days ? (
          <T>
            So was <Var>{second.model.name}</Var>.
          </T>
        ) : (
          <T>
            <Var>{second.model.name}</Var> is next with <Var>{format.count(second.days)}</Var>.
          </T>
        )
      }
      caption={gt`Your main model each day`}
    >
      {(size) => (
        <MainModelChart
          mainModel={mainModel}
          format={format}
          daysLabel={(days) =>
            gt`${plural({ days }, { one: part`${{ days }} day`, other: part`${{ days }} days` })}`
          }
          size={size}
        />
      )}
    </CardLayout>
  );
}

function HandoffsCard({
  handoffs,
}: {
  readonly handoffs: NonNullable<WrappedSummary["handoffs"]>;
}) {
  const gt = useGT();
  const format = useWrappedFormat();
  const most = handoffs[0]!;
  const other = handoffs.find((pair) => pair.from.name !== most.from.name);
  const [boss, helper] = nicknames(most.from, most.to);
  const [otherBoss, otherHelper] = other ? nicknames(other.from, other.to) : [];
  const tasks = format.count(most.tasks);
  return (
    <CardLayout
      title={
        <T>
          <Var>{<ModelName {...boss} />}</Var> keeps{" "}
          <Highlight>
            <Var>{<ModelName {...helper} />}</Var>
          </Highlight>{" "}
          busy.
        </T>
      }
      line={
        other && otherBoss && otherHelper ? (
          <T>
            That's <Var>{tasks}</Var> tasks.{" "}
            <Var>{otherBoss.name === boss.name ? other.from.name : otherBoss.name}</Var> gave{" "}
            <Var>{otherHelper.name}</Var> <Var>{format.count(other.tasks)}</Var>.
          </T>
        ) : (
          <T>
            That's <Var>{tasks}</Var> tasks.
          </T>
        )
      }
      caption={gt`Tasks sent from one model to another`}
    >
      {(size) => (
        <HandoffsChart
          handoffs={handoffs}
          format={format}
          tasksLabel={(count) =>
            gt`${{ tasks: format.count(count) }} ${plural({ count }, { one: "task", other: "tasks" })}`
          }
          size={size}
        />
      )}
    </CardLayout>
  );
}

function LaunchesCard({
  launches,
}: {
  readonly launches: NonNullable<WrappedSummary["launches"]>;
}) {
  const gt = useGT();
  const format = useWrappedFormat();
  const days = launches.map((launch) => launch.daysAfter).toSorted((a, b) => a - b);
  const sameDay = days.filter((day) => day === 0).length;
  const typical = Math.max(1, days[days.length >> 1]!);
  const earliest = launches.reduce((a, b) => (b.daysAfter < a.daysAfter ? b : a));
  return (
    <CardLayout
      title={
        sameDay >= 2 ? (
          <T>
            You tried{" "}
            <Highlight>
              <Var>{format.count(sameDay)}</Var> new models
            </Highlight>{" "}
            the day they came out.
          </T>
        ) : (
          <T>
            You try new models about{" "}
            <Highlight>
              <Var>{format.count(typical)}</Var>{" "}
              <Plural n={typical} one="day">
                days
              </Plural>
            </Highlight>{" "}
            after they come out.
          </T>
        )
      }
      line={
        earliest.daysAfter < 0 ? (
          <T>
            You were <Var>{format.count(-earliest.daysAfter)}</Var>{" "}
            <Plural n={-earliest.daysAfter} one="day">
              days
            </Plural>{" "}
            early to <Var>{earliest.model.name}</Var>.
          </T>
        ) : null
      }
      caption={gt`When you first tried each new model`}
    >
      {(size) => (
        <LaunchesChart
          launches={launches}
          daysLabel={(after) => {
            const days = Math.abs(after);
            return after === 0
              ? gt`Day one`
              : after < 0
                ? gt`${plural({ days }, { one: part`${{ days }} day early`, other: part`${{ days }} days early` })}`
                : gt`${plural({ days }, { one: part`${{ days }} day later`, other: part`${{ days }} days later` })}`;
          }}
          size={size}
        />
      )}
    </CardLayout>
  );
}

function ModelTurnsCard({
  modelTurns: { models, slower, faster },
}: {
  readonly modelTurns: NonNullable<WrappedSummary["modelTurns"]>;
}) {
  const gt = useGT();
  const format = useWrappedFormat();
  const slow = models[slower]!;
  const fast = models[faster]!;
  const [slowName, fastName] = nicknames(slow.model, fast.model);
  const times = slow.minutes / fast.minutes;
  const similar = times < 1.75;
  return (
    <CardLayout
      title={
        similar ? (
          <T>
            <Highlight>
              <Var>{<ModelName {...models[0]!.model} />}</Var>
            </Highlight>{" "}
            had your longest turns.
          </T>
        ) : times < 2.75 ? (
          <T>
            <Var>{<ModelName {...slowName} />}</Var> takes <Highlight>twice as long</Highlight> as{" "}
            <Var>{<ModelName {...fastName} />}</Var>.
          </T>
        ) : (
          <T>
            <Var>{<ModelName {...slowName} />}</Var> takes{" "}
            <Highlight>
              <Var>{format.count(times)}</Var> times as long
            </Highlight>{" "}
            as <Var>{<ModelName {...fastName} />}</Var>.
          </T>
        )
      }
      line={
        similar ? (
          <T>
            A typical turn is <Var>{format.duration(models[0]!.minutes, "long")}</Var>.
          </T>
        ) : (
          <T>
            A typical turn is <Var>{format.duration(slow.minutes, "long")}</Var>, against{" "}
            <Var>{format.duration(fast.minutes, "long")}</Var>.
          </T>
        )
      }
      caption={gt`How long a typical turn takes`}
    >
      {(size) => (
        <ModelTurnsChart
          models={models}
          highlighted={similar ? [0] : [slower, faster]}
          format={format}
          size={size}
        />
      )}
    </CardLayout>
  );
}

interface TrendProps {
  readonly trend: WrappedTrend;
  readonly unit: WrappedUnit;
}

function trendParts({ bars, peak, latest, changedFrom }: WrappedTrend) {
  return {
    from: changedFrom === null ? null : bars[changedFrom]!,
    peak: bars[peak]!,
    latest: bars[latest]!,
    highlighted: changedFrom === null ? [peak] : [changedFrom, latest],
  };
}

function PromptsPerDayCard({ trend, unit }: TrendProps) {
  const gt = useGT();
  const format = useWrappedFormat();
  const { from, peak, latest, highlighted } = trendParts(trend);
  const peakPeriod = format.period(peak.start, unit);
  return (
    <CardLayout
      title={
        from ? (
          <T>
            You went from{" "}
            <Highlight>
              <Var>{format.count(from.value!)}</Var> to <Var>{format.count(latest.value!)}</Var>
            </Highlight>{" "}
            prompts a day.
          </T>
        ) : (
          <T>
            <Select
              value={unit}
              month={
                <>
                  You prompted most in{" "}
                  <Highlight>
                    <Var>{peakPeriod}</Var>
                  </Highlight>
                  .
                </>
              }
              week={
                <>
                  You prompted most the week of{" "}
                  <Highlight>
                    <Var>{peakPeriod}</Var>
                  </Highlight>
                  .
                </>
              }
              day={
                <>
                  You prompted most on{" "}
                  <Highlight>
                    <Var>{peakPeriod}</Var>
                  </Highlight>
                  .
                </>
              }
            />
          </T>
        )
      }
      line={
        from ? (
          <Since from={from.start} to={latest.start} unit={unit} />
        ) : unit === "day" ? (
          <T>
            <Var>{format.count(peak.value!)}</Var> prompts.
          </T>
        ) : (
          <T>
            <Var>{format.count(peak.value!)}</Var> prompts a day.
          </T>
        )
      }
      caption={unit === "day" ? gt`Your prompts by day` : gt`Average prompts per active day`}
    >
      {(size) => (
        <TrendChart
          trend={trend}
          highlighted={highlighted}
          unit={unit}
          format={format}
          show={format.count}
          size={size}
        />
      )}
    </CardLayout>
  );
}

/** The span of a change. Only months and weeks are compared with each other. */
function Since({ from, to, unit }: { from: string; to: string; unit: WrappedUnit }) {
  const format = useWrappedFormat();
  return unit === "month" ? (
    <T>
      <Var>{format.period(from, unit)}</Var> to <Var>{format.period(to, unit)}</Var>.
    </T>
  ) : (
    <T>
      Since the week of <Var>{format.period(from, unit)}</Var>.
    </T>
  );
}

function ThreadsAtOnceCard({ trend, unit }: TrendProps) {
  const gt = useGT();
  const format = useWrappedFormat();
  const { from, peak, latest, highlighted } = trendParts(trend);
  const peakPeriod = format.period(peak.start, unit);
  return (
    <CardLayout
      title={
        from ? (
          <T>
            You went from{" "}
            <Highlight>
              <Var>{format.count(from.value!)}</Var> to <Var>{format.count(latest.value!)}</Var>{" "}
              threads
            </Highlight>{" "}
            at once.
          </T>
        ) : (
          <T>
            <Select
              value={unit}
              month={
                <>
                  You ran the most threads at once in{" "}
                  <Highlight>
                    <Var>{peakPeriod}</Var>
                  </Highlight>
                  .
                </>
              }
              week={
                <>
                  You ran the most threads at once the week of{" "}
                  <Highlight>
                    <Var>{peakPeriod}</Var>
                  </Highlight>
                  .
                </>
              }
              day={
                <>
                  You ran the most threads at once on{" "}
                  <Highlight>
                    <Var>{peakPeriod}</Var>
                  </Highlight>
                  .
                </>
              }
            />
          </T>
        )
      }
      line={
        from ? (
          <Since from={from.start} to={latest.start} unit={unit} />
        ) : unit === "day" ? (
          <T>
            <Var>{format.count(peak.value!)}</Var> of them.
          </T>
        ) : (
          <T>
            <Var>{format.count(peak.value!)}</Var> on a typical day.
          </T>
        )
      }
      caption={
        unit === "day"
          ? gt`Most threads running at once`
          : gt`Threads running at once on a typical day`
      }
    >
      {(size) => (
        <TrendChart
          trend={trend}
          highlighted={highlighted}
          unit={unit}
          format={format}
          show={format.count}
          size={size}
        />
      )}
    </CardLayout>
  );
}

function TurnMinutesCard({ trend, unit }: TrendProps) {
  const gt = useGT();
  const format = useWrappedFormat();
  const { from, peak, latest, highlighted } = trendParts(trend);
  const peakPeriod = format.period(peak.start, unit);
  const then = from ?? peak;
  const long = (minutes: number) => format.duration(minutes, "long");
  return (
    <CardLayout
      title={
        !from ? (
          <T>
            <Select
              value={unit}
              month={
                <>
                  Agent turns were longest in{" "}
                  <Highlight>
                    <Var>{peakPeriod}</Var>
                  </Highlight>
                  .
                </>
              }
              week={
                <>
                  Agent turns were longest the week of{" "}
                  <Highlight>
                    <Var>{peakPeriod}</Var>
                  </Highlight>
                  .
                </>
              }
              day={
                <>
                  Agent turns were longest on{" "}
                  <Highlight>
                    <Var>{peakPeriod}</Var>
                  </Highlight>
                  .
                </>
              }
            />
          </T>
        ) : latest.value! > from.value! ? (
          <T>
            Agent turns got <Highlight>longer</Highlight>.
          </T>
        ) : (
          <T>
            Agent turns got <Highlight>shorter</Highlight>.
          </T>
        )
      }
      line={
        then === latest ? (
          <T>
            A typical turn is <Var>{long(latest.value!)}</Var>.
          </T>
        ) : (
          <T>
            A typical turn went from <Var>{long(then.value!)}</Var> to{" "}
            <Var>{long(latest.value!)}</Var>.
          </T>
        )
      }
      caption={gt`How long a typical turn takes`}
    >
      {(size) => (
        <TrendChart
          trend={trend}
          highlighted={highlighted}
          unit={unit}
          format={format}
          show={
            size.width / trend.bars.length > 70
              ? (minutes) => format.duration(minutes, "short")
              : format.minutes
          }
          size={size}
        />
      )}
    </CardLayout>
  );
}

function ThreadsSettledCard({
  trend,
  unit,
  total,
  since,
}: TrendProps & { readonly total: number; readonly since: string }) {
  const gt = useGT();
  const format = useWrappedFormat();
  const most = trend.bars[trend.peak]!;
  const peak = format.period(most.start, unit);
  const tied = trend.bars.filter((bar) => bar.value === most.value).length > 1;
  return (
    <CardLayout
      title={
        <T>
          You got through{" "}
          <Highlight>
            <Var>{format.count(total)}</Var> threads
          </Highlight>{" "}
          since <Var>{unit === "month" ? format.period(since, unit) : format.day(since)}</Var>.
        </T>
      }
      line={
        tied ? null : (
          <T>
            <Select
              value={unit}
              month={
                <>
                  <Var>{peak}</Var> was the biggest month.
                </>
              }
              week={
                <>
                  The week of <Var>{peak}</Var> was the biggest.
                </>
              }
              day={
                <>
                  <Var>{peak}</Var> was the biggest day.
                </>
              }
            />
          </T>
        )
      }
      caption={
        unit === "month"
          ? gt`Your threads that settled each month`
          : unit === "week"
            ? gt`Your threads that settled each week`
            : gt`Your threads that settled each day`
      }
    >
      {(size) => (
        <TrendChart
          trend={trend}
          highlighted={tied ? [] : [trend.peak]}
          unit={unit}
          format={format}
          show={format.count}
          size={size}
        />
      )}
    </CardLayout>
  );
}

function HoursCard({ hours }: { readonly hours: NonNullable<WrappedSummary["hours"]> }) {
  const gt = useGT();
  const format = useWrappedFormat();
  const { quiet, busiest } = hours;
  const from = format.clock(quiet.from);
  const to = format.clock((quiet.from + quiet.length) % 24);
  const busy = format.clock(busiest);
  const count = hours.prompts[busiest]!;
  return (
    <CardLayout
      title={
        !quiet.daytime ? (
          <T>
            You prompt most at{" "}
            <Highlight>
              <Var>{busy}</Var>
            </Highlight>
            .
          </T>
        ) : quiet.prompts === 0 ? (
          <T>
            You never prompt from{" "}
            <Highlight>
              <Var>{from}</Var> to <Var>{to}</Var>
            </Highlight>
            .
          </T>
        ) : (
          <T>
            You barely prompt from{" "}
            <Highlight>
              <Var>{from}</Var> to <Var>{to}</Var>
            </Highlight>
            .
          </T>
        )
      }
      line={
        quiet.daytime ? (
          <T>
            You're busiest at <Var>{busy}</Var>.
          </T>
        ) : (
          <T>
            You're quiet from <Var>{from}</Var> to <Var>{to}</Var>.
          </T>
        )
      }
      caption={gt`Your prompts by hour`}
    >
      {(size) => (
        <HoursChart
          hours={hours}
          format={format}
          busiestLabel={gt`${{ prompts: format.count(count) }} ${plural({ count }, { one: "prompt", other: "prompts" })}`}
          quietLabel={gt`${{ from }} to ${{ to }}`}
          size={size}
        />
      )}
    </CardLayout>
  );
}

function StartedCard({
  beforePercent,
  since,
}: {
  readonly beforePercent: number;
  readonly since: string;
}) {
  const gt = useGT();
  const format = useWrappedFormat();
  const percent = format.percent(beforePercent / 100);
  const day = format.day(since);
  return (
    <CardLayout
      title={
        <T>
          You started before{" "}
          <Highlight>
            <Var>{percent}</Var>
          </Highlight>{" "}
          of people.
        </T>
      }
      line={
        <T>
          Your first prompt was <Var>{day}</Var>.
        </T>
      }
      caption={gt`Everyone in T3 Code, by first day`}
    >
      {(size) => (
        <StartedChart
          share={1 - beforePercent / 100}
          you={gt`You, ${{ day }}`}
          others={gt`${{ percent }} started later`}
          size={size}
        />
      )}
    </CardLayout>
  );
}

type ComparisonKey =
  | "busiestDay"
  | "agentMinutesPerPrompt"
  | "agentsAtOnce"
  | "tasksHandedOff"
  | "nightPrompts"
  | "earlyPrompts"
  | "weekendPrompts"
  | "phonePrompts";

function useComparisonText(
  id: ComparisonKey,
  summary: WrappedSummary,
  value: string,
  typical: string,
) {
  const gt = useGT();
  const format = useWrappedFormat();
  switch (id) {
    case "busiestDay":
      return {
        title: (
          <T>
            On your busiest day, you sent{" "}
            <Highlight>
              <Var>{value}</Var> prompts
            </Highlight>
            .
          </T>
        ),
        line: (
          <T>
            <Var>{format.weekdayAndDay(summary.busiestDay!.day)}</Var>. Typical is{" "}
            <Var>{typical}</Var>.
          </T>
        ),
        caption: gt`Prompts on your busiest day`,
      };
    case "agentMinutesPerPrompt":
      return {
        title: (
          <T>
            You average{" "}
            <Highlight>
              <Var>{value}</Var>
            </Highlight>{" "}
            of agent work per prompt.
          </T>
        ),
        line: (
          <T>
            That counts every agent, even when they ran at the same time. Typical is{" "}
            <Var>{typical}</Var>.
          </T>
        ),
        caption: gt`Average agent work per prompt`,
      };
    case "agentsAtOnce":
      return {
        title: (
          <T>
            You had{" "}
            <Highlight>
              <Var>{value}</Var> agents
            </Highlight>{" "}
            running at once.
          </T>
        ),
        caption: gt`Most agents at once`,
      };
    case "tasksHandedOff":
      return {
        title: (
          <T>
            Your agents handed off{" "}
            <Highlight>
              <Var>{value}</Var> tasks
            </Highlight>{" "}
            to other agents.
          </T>
        ),
        caption: gt`Tasks handed to other agents`,
      };
    case "nightPrompts":
      return {
        title: (
          <T>
            <Highlight>
              <Var>{value}</Var>
            </Highlight>{" "}
            of your prompts were after midnight.
          </T>
        ),
        caption: gt`Prompts from midnight to 5 AM`,
      };
    case "earlyPrompts":
      return {
        title: (
          <T>
            <Highlight>
              <Var>{value}</Var>
            </Highlight>{" "}
            of your prompts were before 9 AM.
          </T>
        ),
        caption: gt`Prompts from 5 to 9 AM`,
      };
    case "weekendPrompts":
      return {
        title: (
          <T>
            <Highlight>
              <Var>{value}</Var>
            </Highlight>{" "}
            of your prompts were on weekends.
          </T>
        ),
        caption: gt`Prompts on weekends`,
      };
    case "phonePrompts":
      return {
        title: (
          <T>
            <Highlight>
              <Var>{value}</Var>
            </Highlight>{" "}
            of your prompts came from your phone.
          </T>
        ),
        caption: gt`Prompts from your phone`,
      };
  }
}

function ComparisonCard({
  id,
  comparison: { value, typical, topPercent },
  summary,
}: {
  readonly id: ComparisonKey;
  readonly comparison: WrappedComparison;
  readonly summary: WrappedSummary;
}) {
  const format = useWrappedFormat();
  const show = (amount: number) => {
    switch (id) {
      case "agentMinutesPerPrompt":
        return format.duration(amount, "long");
      case "busiestDay":
      case "agentsAtOnce":
      case "tasksHandedOff":
        return format.count(amount);
      default:
        return format.percent(amount);
    }
  };
  const { title, line, caption } = useComparisonText(id, summary, show(value), show(typical));
  return (
    <CardLayout
      title={title}
      line={
        line ?? (
          <T context="a typical person's number, next to the reader's own">
            Typical is <Var>{show(typical)}</Var>.
          </T>
        )
      }
      topPercent={topPercent}
      caption={caption}
    >
      {(size) => <CompareChart value={value} typical={typical} show={show} size={size} />}
    </CardLayout>
  );
}

export interface WrappedCard {
  readonly id: string;
  /** Background hue, from 0 to 360. */
  readonly hue: number;
  /** True when the numbers cover only the compared days. */
  readonly compared?: boolean;
  readonly content: ReactNode;
}

const COMPARED_HUES: Record<ComparisonKey, number> = {
  busiestDay: 20,
  agentMinutesPerPrompt: 325,
  tasksHandedOff: 160,
  agentsAtOnce: 250,
  nightPrompts: 270,
  earlyPrompts: 60,
  weekendPrompts: 160,
  phonePrompts: 230,
};

/** Models first, then the year, then everyone else, the rarest last. Missing parts are skipped. */
export function wrappedCards(summary: WrappedSummary): ReadonlyArray<WrappedCard> {
  const { families, mainModel, handoffs, launches, modelTurns, hours, unit, since } = summary;
  const leads = families && familyLeads(families);
  const compared = (Object.keys(COMPARED_HUES) as ComparisonKey[])
    .flatMap((id) => {
      const comparison = summary[id];
      return comparison ? [{ id, comparison }] : [];
    })
    .sort(
      (a, b) =>
        b.comparison.topPercent - a.comparison.topPercent ||
        Number(a.id === "agentsAtOnce") - Number(b.id === "agentsAtOnce"),
    );
  const cards: ReadonlyArray<WrappedCard | false | null | undefined> = [
    families &&
      leads && {
        id: "families",
        hue: 285,
        content: <FamiliesCard families={families} leads={leads} unit={unit} />,
      },
    mainModel && { id: "mainModel", hue: 245, content: <MainModelCard mainModel={mainModel} /> },
    handoffs?.[0] && { id: "handoffs", hue: 290, content: <HandoffsCard handoffs={handoffs} /> },
    launches && { id: "launches", hue: 325, content: <LaunchesCard launches={launches} /> },
    modelTurns && {
      id: "modelTurns",
      hue: 262,
      content: <ModelTurnsCard modelTurns={modelTurns} />,
    },
    summary.promptsPerDay && {
      id: "promptsPerDay",
      hue: 160,
      content: <PromptsPerDayCard trend={summary.promptsPerDay} unit={unit} />,
    },
    summary.threadsAtOnce && {
      id: "threadsAtOnce",
      hue: 230,
      content: <ThreadsAtOnceCard trend={summary.threadsAtOnce} unit={unit} />,
    },
    summary.turnMinutes && {
      id: "turnMinutes",
      hue: 20,
      content: <TurnMinutesCard trend={summary.turnMinutes} unit={unit} />,
    },
    summary.threadsSettled !== undefined &&
      since !== null && {
        id: "threadsSettled",
        hue: 195,
        content: (
          <ThreadsSettledCard
            trend={summary.threadsSettled}
            unit={unit}
            total={summary.settledThreads}
            since={since}
          />
        ),
      },
    hours && { id: "hours", hue: 285, content: <HoursCard hours={hours} /> },
    summary.startedBeforePercent !== undefined &&
      since !== null && {
        id: "started",
        hue: 230,
        content: <StartedCard beforePercent={summary.startedBeforePercent} since={since} />,
      },
    ...compared.map(({ id, comparison }) => ({
      id,
      hue: COMPARED_HUES[id],
      compared: true,
      content: <ComparisonCard id={id} comparison={comparison} summary={summary} />,
    })),
  ];
  return cards.filter((card) => !!card);
}
