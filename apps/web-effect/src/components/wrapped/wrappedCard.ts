import {
  type CardFrame,
  type CardLayout,
  exportFilename,
  type Scene,
} from "@t3tools/client-runtime/state/wrapped-scene";
import {
  exportShareCard,
  type ShareCardCopy,
} from "@t3tools/client-runtime/state/wrapped-share-card";
import * as format from "@t3tools/client-runtime/state/wrapped-format";
import type { WrappedReport } from "@t3tools/shared/wrappedReport";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Command from "effect/ui/Command";
import type * as Html from "effect/ui/html/Html";
import { msg, part, plural } from "gt-i18n";

import type { messagesFor } from "../../i18n/messages.ts";

// apps/web's stage.tsx SceneSvg and CardStage's save and copy, over client-runtime's share card.

type M = ReturnType<typeof messagesFor>;

/** apps/web's useShareCopy: the card's words in the viewer's language. */
export const shareCopy = (m: M, report: WrappedReport, locale: string): ShareCardCopy => {
  const days = report.mainModel?.ranking[0]?.days ?? 0;
  const place = report.rankings.find(({ stat }) => stat === "agentsAtOnce");
  const agents = Math.max(1, report.peakAgents);
  const longest = report.longestThread?.prompts ?? 0;
  const hours = Math.round(report.workday?.agentHours ?? 0);
  return {
    locale,
    mainModel: m(msg("My main model")),
    mainModelDays: m(
      msg`for ${plural({ count: days }, { one: part`${{ formatted: format.count(days, locale) }} day`, other: part`${{ formatted: format.count(days, locale) }} days` })}`,
    ),
    prompts: m(msg`${plural({ count: report.prompts }, { one: "prompt", other: "prompts" })}`),
    longestThread: m(
      msg`${plural({ count: longest }, { one: "prompt in one thread", other: "prompts in one thread" })}`,
    ),
    threads: m(
      msg`${plural({ count: report.settledThreads }, { one: "thread done", other: "threads done" })}`,
    ),
    agents: m(msg`${plural({ count: agents }, { one: "agent at once", other: "agents at once" })}`),
    agentsRank: place
      ? m(msg`Top ${{ percent: format.topPercent(place.topPercent, locale) }}`)
      : null,
    activeDays: m(
      msg`${plural({ count: report.daily.length }, { one: "active day", other: "active days" })}`,
    ),
    workdayHours: m(
      msg`${plural({ count: hours }, { one: "agent hour in one day", other: "agent hours in one day" })}`,
    ),
    busiestHour: m(msg("my busiest hour")),
    wrapped: m(msg`Wrapped ${{ year: String(report.year) }}`),
  };
};

/** The card as inline SVG; the PNG draws the same scene on a canvas. */
export const sceneSvg = <Msg>(h: Html.H<Msg>, scene: Scene, label: string) =>
  h.svg
    .attr("viewBox", `0 0 ${scene.W} ${scene.H}`)
    .attr("role", "img")
    .attr("aria-label", label)
    // WebKit otherwise widens small text after layout has measured it at full size.
    .attr("text-rendering", "geometricPrecision")
    .children(
      ...scene.prims.map((p, index) => {
        if (p.k === "rect") {
          return h.rect
            .key(`p${index}`)
            .attr("x", String(p.x))
            .attr("y", String(p.y))
            .attr("width", String(p.w))
            .attr("height", String(p.h))
            .attr("rx", String(Math.max(0, Math.min(p.r, p.w / 2, p.h / 2))))
            .attr("fill", p.fill);
        }
        if (p.k === "mark") {
          return h.g
            .key(`p${index}`)
            .attr("fill", p.fill)
            .attr(
              "transform",
              `translate(${p.x} ${p.y}) scale(${p.scale}) translate(${-p.mark.x} ${-p.mark.y})`,
            )
            .children(
              ...p.mark.paths.map(({ d, fillRule }) =>
                fillRule === undefined
                  ? h.path.key(d).attr("d", d)
                  : h.path.key(d).attr("d", d).attr("fill-rule", fillRule),
              ),
            );
        }
        return h.svgText
          .key(`p${index}`)
          .attr("x", String(p.x))
          .attr("y", String(p.y))
          .attr("fill", p.fill)
          .attr("font-size", String(p.size))
          .attr("font-weight", String(p.weight))
          .attr("letter-spacing", String(p.track * p.size))
          .attr("text-anchor", p.anchor)
          .children(p.s);
      }),
    );

export const CardAction = Schema.Literals(["copy", "save"]);
export type CardAction = typeof CardAction.Type;

const ReportArg = Schema.declare(
  (input: unknown): input is WrappedReport => typeof input === "object" && input !== null,
);
const CopyArg = Schema.declare(
  (input: unknown): input is ShareCardCopy => typeof input === "object" && input !== null,
);

const cardArgs = {
  report: ReportArg,
  layout: Schema.Literals(["land", "port"]),
  frame: Schema.Literals(["dark", "light"]),
  copy: CopyArg,
};

const png = (args: {
  readonly report: WrappedReport;
  readonly layout: CardLayout;
  readonly frame: CardFrame;
  readonly copy: ShareCardCopy;
}) => exportShareCard(args.report, args.layout, args.frame, args.copy);

/** Save PNG: the card as a download. Succeeds once the browser has it. */
export const SaveShareCard = Command.make("t3/Wrapped/SaveShareCard", { args: cardArgs }, (args) =>
  Effect.tryPromise({
    try: async () => {
      const url = URL.createObjectURL(await png(args));
      const link = Object.assign(document.createElement("a"), {
        href: url,
        download: exportFilename(args.report.year),
      });
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    },
    catch: () => "the card could not be drawn or handed over",
  }).pipe(Effect.isSuccess),
);

/** Copy Image: the card on the clipboard. */
export const CopyShareCard = Command.make("t3/Wrapped/CopyShareCard", { args: cardArgs }, (args) =>
  Effect.tryPromise({
    try: async () => {
      // Safari only takes a clipboard write whose blob is still a promise inside the click.
      const image = png(args);
      try {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": image })]);
      } catch {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": await image })]);
      }
    },
    catch: () => "the card could not be drawn or handed over",
  }).pipe(Effect.isSuccess),
);
