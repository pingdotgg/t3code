import { getProviderClient } from "@t3tools/client-runtime/provider-clients";
import * as format from "@t3tools/client-runtime/state/wrapped-format";
import {
  bestRanking,
  familyStory,
  machinesStory,
  type SlideId,
} from "@t3tools/client-runtime/state/wrapped-slides";
import type { WrappedFamily } from "@t3tools/contracts/wrapped";
import type { WrappedReport, WrappedTitle } from "@t3tools/shared/wrappedReport";
import { msg, part, plural } from "gt-i18n";

import type { messagesFor } from "../../i18n/messages.ts";

type M = ReturnType<typeof messagesFor>;

/** apps/web's families.tsx names: the three labs by name, the other agents by their client's. */
const familyName = (family: WrappedFamily): string => {
  switch (family) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "gemini":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- a product name
      return "Gemini";
    case "other":
      return "";
    default:
      return getProviderClient(family)?.label ?? family;
  }
};

const HOUR_MS = 3_600_000;

export const titleName = (m: M, title: WrappedTitle): string => {
  switch (title) {
    case "airTrafficController":
      return m(msg("Air Traffic Controller"));
    case "middleManager":
      return m(msg("Middle Manager"));
    case "absenteeBoss":
      return m(msg("Absentee Boss"));
    case "speedrunner":
      return m(msg("Sprinter"));
    case "nightShift":
      return m(msg("Night Shift"));
    case "openingShift":
      return m(msg("Opening Shift"));
    case "weekendWarrior":
      return m(msg("Weekend Shift"));
    case "remoteWorker":
      return m(msg("Remote Worker"));
    case "freeAgent":
      return m(msg("Free Agent"));
    case "regular":
      return m(msg("Regular"));
  }
};

/** apps/web's useQualification: the line under the title, from the rarest place. */
const qualification = (m: M, report: WrappedReport, locale: string): string => {
  const best = report.rankings[0];
  if (!best) return m(msg`${{ prompts: format.count(report.prompts, locale) }} prompts this year.`);
  const n = format.count(Math.round(best.value), locale);
  const share = format.percent(best.value, locale);
  const beat = format.beatPercent(best.topPercent, locale);
  switch (best.stat) {
    case "agentsAtOnce":
      return m(msg`You ran ${{ n }} agents at once, more than ${{ beat }} of people.`);
    case "tasksHandedOff":
      return m(
        msg`Your agents handed off ${{ n }} tasks in a month, more than ${{ beat }} of people.`,
      );
    case "agentMinutesPerPrompt":
      return m(
        msg`Your agents worked ${{ n }} minutes per prompt, more than ${{ beat }} of people.`,
      );
    case "busiestDay": {
      const busiest = report.daily.findLast(({ prompts }) => prompts === best.value);
      return busiest
        ? m(
            msg`You sent ${{ n }} prompts on ${{ date: format.longDay(busiest.day, locale) }}, more than ${{ beat }} of people on their busiest day.`,
          )
        : m(msg`You sent ${{ n }} prompts in one day, more than ${{ beat }} of people.`);
    }
    case "nightPrompts":
      return m(
        msg`${{ share }} of your prompts came after midnight, more than ${{ beat }} of people.`,
      );
    case "earlyPrompts":
      return m(
        msg`${{ share }} of your prompts came from 5 to 9 AM, more than ${{ beat }} of people.`,
      );
    case "weekendPrompts":
      return m(
        msg`${{ share }} of your prompts came on weekends, more than ${{ beat }} of people.`,
      );
    case "phonePrompts":
      return m(
        msg`${{ share }} of your prompts came from a phone, more than ${{ beat }} of people.`,
      );
  }
};

const rankingTitle = (m: M, report: WrappedReport, locale: string): string => {
  const best = bestRanking(report)!;
  const value = format.count(Math.round(best.value), locale);
  const share = format.percent(best.value, locale);
  switch (best.stat) {
    case "agentsAtOnce":
      return "";
    case "tasksHandedOff":
      return m(msg`Your agents handed off ${{ value }} tasks.`);
    case "agentMinutesPerPrompt":
      return m(msg`One prompt gets you ${{ value }} minutes of agent work.`);
    case "busiestDay":
      return m(msg`You sent ${{ value }} prompts in one day.`);
    case "nightPrompts":
      return m(msg`${{ share }} of your prompts come after midnight.`);
    case "earlyPrompts":
      return m(msg`${{ share }} of your prompts come between 5 and 9 AM.`);
    case "weekendPrompts":
      return m(msg`${{ share }} of your prompts come on weekends.`);
    case "phonePrompts":
      return m(msg`${{ share }} of your prompts come from your phone.`);
  }
};

/** What a slide says, as apps/web's slides.tsx titles say it. */
export const slideHeadline = (
  m: M,
  id: Exclude<SlideId, "finale" | "title">,
  report: WrappedReport,
  locale: string,
): string => {
  switch (id) {
    case "start": {
      if (report.startedBeforePercent !== undefined) {
        const percent = format.percent(report.startedBeforePercent / 100, locale);
        return m(msg`You started before ${{ percent }} of people.`);
      }
      const formatted = format.count(report.prompts, locale);
      const since = format.longDay(report.since ?? report.comparedFrom, locale);
      return m(
        msg`${plural({ count: report.prompts }, { one: part`${{ formatted }} prompt`, other: part`${{ formatted }} prompts` })} since ${{ since }}.`,
      );
    }
    case "families": {
      const { first, switches, leaders } = familyStory(report.families!)!;
      if (leaders.length < 2) return m(msg`You stuck with ${{ name: familyName(first) }}.`);
      const [a, b] = [familyName(leaders[0]!), familyName(leaders[1]!)];
      return switches.length === 1
        ? m(msg`${{ a }} or ${{ b }}? You switched once.`)
        : switches.length === 2
          ? m(msg`${{ a }} or ${{ b }}? You switched twice.`)
          : m(
              msg`${{ a }} or ${{ b }}? You switched ${plural({ count: switches.length }, { one: part`${{ count: switches.length }} time`, other: part`${{ count: switches.length }} times` })}.`,
            );
    }
    case "mainModel": {
      const top = report.mainModel!.ranking[0]!;
      return m(
        msg`${{ model: top.model.name }} was your main model for ${plural({ count: top.days }, { one: part`${{ count: top.days }} day`, other: part`${{ count: top.days }} days` })}.`,
      );
    }
    case "spend":
      return m(
        msg`You ran at least ${{ usd: format.dollars(Math.round(report.spend!.totalUsd), locale) }} worth of agents in T3 Code.`,
      );
    case "machines": {
      const machines = report.machines!;
      const usd = format.dollars(machines.usd, locale);
      switch (machinesStory(report)) {
        case "share":
          return m(
            msg`All your tools came to ${{ usd }}. ${{ share: format.percent(machines.t3Usd / machines.usd, locale) }} was in T3 Code.`,
          );
        case "atLeast":
          return m(msg`Your tools came to at least ${{ usd }}.`);
        case "place":
          return m(
            msg`You outspent ${{ beat: format.beatPercent(report.spend!.topPercent!, locale) }} of people in T3 Code.`,
          );
        default:
          return m(msg`${{ machine: machines.list[0]?.label ?? "" }} spent the most.`);
      }
    }
    case "launches": {
      const quickest = report.launches![0]!;
      const hours = (quickest.triedAt - quickest.launchedAt) / HOUR_MS;
      const name = quickest.model.name;
      if (hours <= 1) return m(msg`You tried ${{ name }} within the hour.`);
      const waited =
        hours < 48
          ? format.unit(Math.round(hours), "hour", locale)
          : format.unit(Math.round(hours / 24), "day", locale);
      return m(msg`It took you ${{ waited }} to try ${{ name }}.`);
    }
    case "handoffs": {
      const most = report.handoffs![0]!;
      const [from, to] = [format.nickname(most.from.name), format.nickname(most.to.name)];
      const [giver, taker] = from === to ? [most.from.name, most.to.name] : [from, to];
      return m(msg`${{ taker }} works for ${{ giver }}.`);
    }
    case "hours": {
      const { busiest, quiet } = report.hours!;
      const hour = (at: number) => format.formatHourLabel(at % 24, locale);
      return quiet
        ? m(
            msg`You barely prompt from ${{ from: hour(quiet.from) }} to ${{ to: hour(quiet.from + quiet.length) }}.`,
          )
        : m(msg`${{ hour: hour(busiest) }} is your hour.`);
    }
    case "promptsPerDay": {
      const trend = report.promptsPerDay!;
      const value = (index: number) =>
        format.count(Math.max(1, Math.round(trend.bars[index]!.value!)), locale);
      return trend.changedFrom === null
        ? m(msg`At your peak you sent ${{ count: value(trend.peak) }} prompts a day.`)
        : m(
            msg`You went from ${{ from: value(trend.changedFrom) }} to ${{ to: value(trend.latest) }} prompts a day.`,
          );
    }
    case "ranking":
      return rankingTitle(m, report, locale);
    case "agents":
      return m(
        msg`You had ${{ count: format.count(report.peakAgents, locale) }} agents running at once.`,
      );
    case "away": {
      const hours = report.away!.agentHours;
      const shown = hours.toLocaleString(locale, { maximumFractionDigits: hours < 10 ? 1 : 0 });
      return m(msg`Your agents did ${{ hours: shown }} hours of work without you.`);
    }
    case "longestThread":
      return m(
        msg`One thread. ${{ prompts: format.count(report.longestThread!.prompts, locale) }} prompts.`,
      );
    case "workday":
      return m(
        msg`Your agents worked ${{ hours: format.count(Math.max(1, Math.round(report.workday!.agentHours)), locale) }} hours in one day.`,
      );
  }
};

export const titleSlide = (m: M, report: WrappedReport, locale: string) => ({
  name: titleName(m, report.title),
  line: qualification(m, report, locale),
});

/** apps/web's share card numbers, as its useShareCopy words them. */
export const finaleStats = (m: M, report: WrappedReport, locale: string) => {
  const top = report.mainModel?.ranking[0];
  const agents = Math.max(1, report.peakAgents);
  return [
    ...(top
      ? [
          {
            value: top.model.name,
            label: m(
              msg`My main model for ${plural({ count: top.days }, { one: part`${{ formatted: format.count(top.days, locale) }} day`, other: part`${{ formatted: format.count(top.days, locale) }} days` })}`,
            ),
          },
        ]
      : []),
    {
      value: format.count(report.prompts, locale),
      label: m(msg`${plural({ count: report.prompts }, { one: "prompt", other: "prompts" })}`),
    },
    {
      value: format.count(report.settledThreads, locale),
      label: m(
        msg`${plural({ count: report.settledThreads }, { one: "thread done", other: "threads done" })}`,
      ),
    },
    {
      value: format.count(agents, locale),
      label: m(
        msg`${plural({ count: agents }, { one: "agent at once", other: "agents at once" })}`,
      ),
    },
    {
      value: format.count(report.daily.length, locale),
      label: m(
        msg`${plural({ count: report.daily.length }, { one: "active day", other: "active days" })}`,
      ),
    },
  ];
};
