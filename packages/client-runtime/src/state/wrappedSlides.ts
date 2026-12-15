import type { WrappedSummary } from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { msg, part, plural, type M } from "gt-i18n";
import { summarizeWrapped } from "./wrapped.ts";

function escapeText(value: string) {
  return value
    .replace(/\p{Cc}|\p{Cs}/gu, " ")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
const ink = "#111827",
  skyBlue = "#a6caff",
  mint = "#93f2da",
  primary = "#1b4ed8",
  paper = "#f1f3f7",
  purple = "#6141ba",
  pink = "#ff88c9",
  gold = "#ffcf55",
  coral = "#fe633f",
  berry = "#ac1c63",
  lavender = "#d5ceff";
const draw = (n: number, fn: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => fn(i)).join("");
// Reserve a full em for wide glyphs when fitting localized captions in the Pen frames.
function fit(size: number, text: string, width: number) {
  let units = 0;
  for (const glyph of text)
    units += /[\u2e80-\uffff]/u.test(glyph) ? 1 : /[ .,·]/u.test(glyph) ? 0.28 : 0.57;
  return Math.min(size, width / Math.max(units, 1));
}
const t = (
  x: number,
  y: number,
  size: number,
  s: string,
  color = "currentColor",
  weight = 900,
  spacing = -0.052,
  anchor = "start",
) =>
  `<text x="${x}" y="${y}" fill="${color}" font-size="${size}" font-weight="${weight}" letter-spacing="${spacing * size}" text-anchor="${anchor}" font-family="${spacing > 0 ? "monospace" : "Arial, Helvetica, sans-serif"}">${escapeText(s)}</text>`;
const label = (x: number, y: number, s: string, c?: string) => t(x, y, 19, s, c, 700, 0.055);
const line = (x: number, y: number, s: string, c?: string) => t(x, y, 32, s, c, 600, -0.035);
const group = (transform: string, body: string) => `<g transform="${transform}">${body}</g>`;
const rect = (x: number, y: number, w: number, h: number, c: string, r = 0) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${c}"/>`;
const circ = (x: number, y: number, r: number, c: string) =>
  `<circle cx="${x}" cy="${y}" r="${r}" fill="${c}"/>`;
const cursor = (c: string) =>
  `<path d="M0 0 L35 222 87 164 135 254 184 227 135 139 215 128Z" fill="${c}"/>`;
const star = (x: number, y: number, r: number, c: string, n = 14) =>
  `<polygon fill="${c}" points="${draw(n * 2, (i) => {
    let a = (i * Math.PI) / n,
      b = r * (i % 2 ? 0.61 : 1);
    return x + Math.cos(a) * b + "," + (y + Math.sin(a) * b) + " ";
  })}"/>`;
const trail = (x: number, y: number, k: number, colors: readonly string[]) =>
  draw(23, (i) =>
    group(
      `translate(${x + 4 * i} ${y + 8 * i + 62 * Math.sin(i / 5)}) rotate(${-32 + i * 1.85}) scale(${k})`,
      cursor(i === 22 ? (colors[1] ?? ink) : (colors[i % colors.length] ?? ink)),
    ),
  );
export function wrappedBannerArt() {
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 190 70">' +
    trail(25, -6, 0.37, [primary, pink, ink, gold, ink]) +
    star(153, 36, 23, gold, 12) +
    "</svg>"
  );
}
const logo = `<path d="M33.4509 93V47.56H15.5309V37H64.3309V47.56H46.4109V93H33.4509ZM86.7253 93.96C82.832 93.96 78.9653 93.4533 75.1253 92.44C71.2853 91.3733 68.032 89.88 65.3653 87.96L70.4053 78.04C72.5386 79.5867 75.0186 80.8133 77.8453 81.72C80.672 82.6267 83.5253 83.08 86.4053 83.08C89.6586 83.08 92.2186 82.44 94.0853 81.16C95.952 79.88 96.8853 78.12 96.8853 75.88C96.8853 73.7467 96.0586 72.0667 94.4053 70.84C92.752 69.6133 90.0853 69 86.4053 69H80.4853V60.44L96.0853 42.76L97.5253 47.4H68.1653V37H107.365V45.4L91.8453 63.08L85.2853 59.32H89.0453C95.9253 59.32 101.125 60.8667 104.645 63.96C108.165 67.0533 109.925 71.0267 109.925 75.88C109.925 79.0267 109.099 81.9867 107.445 84.76C105.792 87.48 103.259 89.6933 99.8453 91.4C96.432 93.1067 92.0586 93.96 86.7253 93.96Z" fill="currentColor"/>`;
function sky(i: number, bg: string, fg: string) {
  if (i === 4)
    return (
      circ(920, 218, 143, mint) +
      circ(865, 171, 133, ink) +
      star(984, 119, 31, pink, 5) +
      star(819, 219, 42, gold, 5) +
      star(745, 119, 14, paper, 5)
    );
  if (i === 5)
    return draw(7, (j) => star(812 + 33 * j, 210 + 75 * Math.sin(j), 45, j % 2 ? pink : gold, 5));
  if (i === 2)
    return star(907, 214, 145, gold, 17) + circ(907, 214, 77, ink) + circ(907, 214, 57, skyBlue);
  if (i === 1)
    return (
      draw(12, (j) => group("rotate(" + 30 * j + " 920 222)", rect(908, 88, 24, 46, ink, 12))) +
      circ(920, 222, 78, pink)
    );
  return (
    circ(916, 232, 127, i ? coral : gold) +
    draw(7, (j) => rect(765, 210 + 21 * j, 304, 5 + j * 2, bg)) +
    rect(752, 343, 326, 8, fg)
  );
}

const slideOrder = [
  "Cover",
  "Your T3 era",
  "Prompts",
  "Calendar",
  "Busiest day",
  "Personality",
  "Mobile",
  "Models",
  "Recap",
] as const;
type Page = {
  id: (typeof slideOrder)[number];
  bg: string;
  fg: string;
  body: string;
  portrait: string;
};
function modelName(id: string) {
  const label = formatModelSlugName(id).replace(/^(GPT-[\d.]+)-Astra$/, "$1 Astra");
  return label.length > 24 ? label.slice(0, 23) + "…" : label;
}
// Keep the large numeral treatment only when the translation leads with the count.
function countLines(text: string, value: string) {
  return text.startsWith(value)
    ? { headline: value, label: text.slice(value.length).trimStart() }
    : { headline: text, label: "" };
}

function countSize(
  { headline, label }: ReturnType<typeof countLines>,
  size: number,
  budget: number,
) {
  return label ? Math.min(size, budget / headline.length) : fit(size, headline, budget / 2);
}

export function wrappedSlides(
  selected: readonly WrappedSummary[],
  timeZone: string,
  locale: string,
  m: M,
) {
  const data = summarizeWrapped(selected);
  if (!data) return [];
  const {
    first,
    last,
    total,
    threads,
    mobile,
    unknownSurface,
    dates,
    days,
    streak,
    finish,
    active,
    peak,
    hours,
    models,
    pair,
    origin,
    hourIndex: h,
    high,
    top,
  } = data;
  const num = (n: number) => n.toLocaleString(locale);
  const date = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone: "UTC" });
  const dateLabel = (day: string) => date.format(Date.parse(day));
  const clock = new Intl.DateTimeFormat(locale, { hour: "numeric", timeZone: "UTC" });
  const hour = (h: number) => clock.format(h * 3600000);
  const range = [first, last].map((d) => dateLabel(d).toUpperCase()).join(" – ");
  const machines = m(
    msg`${plural({ count: selected.length }, { one: part`${{ count: selected.length }} machine`, other: part`${{ count: selected.length }} machines` })}`,
  );
  const coverCaption = m(msg`${{ range }}   /   ${{ machines: machines.toUpperCase() }}`);
  const peaks = dates.filter((_, i) => days[i] === peak),
    multi = peaks.length > 1;
  const best = peaks[0] ?? first;
  const start = finish - streak + 1;
  const list: Array<[string, number]> =
    models.length > 4
      ? [...models.slice(0, 3), ["", models.slice(3).reduce((n, item) => n + item[1], 0)]]
      : models;
  const times = [
    [msg("Early Bird"), msg("Early Bird."), mint, ink, primary, 4, 9],
    [msg("Morning Person"), msg("Morning Person."), lavender, ink, primary, 9, 12],
    [msg("Afternoon Ace"), msg("Afternoon Ace."), purple, paper, paper, 12, 17],
    [msg("Sunset Coder"), msg("Sunset Coder."), skyBlue, ink, primary, 17, 20],
    [msg("Night Owl"), msg("Night Owl."), ink, paper, skyBlue, 20, 4],
    [msg("Free Spirit"), msg("Free Spirit."), primary, paper, mint, 0, 24],
  ] as const;
  const time = pair?.time ?? 5;
  const [profile, heading, bg, fg, accent, from, to] = times[time] ?? times[5];
  const name = m(heading);
  const mark = time === 2 || time === 4 ? gold : fg;
  const windowTotal = hours
    .filter((_, j) => (from < to ? j >= from && j < to : j >= from || j < to))
    .reduce((a, b) => a + b, 0);
  const tied = hours.filter((n) => n === high).length;
  const at = origin?.firstThread ? Date.parse(origin.firstThread) : null;
  const era =
    at === null
      ? ""
      : at < Date.parse("2026-03-02T02:18:47Z")
        ? "Pre-alpha"
        : at < Date.parse("2026-10-15T21:32:24Z")
          ? "Alpha"
          : "Beta";
  const eraLabel = era
    ? m({ "Pre-alpha": msg("Pre-alpha."), Alpha: msg("Alpha."), Beta: msg("Beta.") }[era])
    : "";
  const result: Page[] = [];
  const firstDay =
    at === null
      ? ""
      : new Intl.DateTimeFormat(locale, {
          month: "short",
          day: "numeric",
          year: "numeric",
          timeZone,
        }).format(at);
  const span = dateLabel(dates[start] ?? first) + " – " + dateLabel(dates[finish] ?? last);
  const streakText = m(msg`Longest streak · ${{ streak: num(streak) }} · ${{ span }}`);
  const modelTitle =
    [m(msg("Solo act.")), m(msg("On repeat.")), m(msg("Duet.")), m(msg("Shuffle."))][
      pair?.mix ?? 0
    ] ?? "";
  const modelLabels = list.map(([id]) => (id ? modelName(id) : m(msg("Other models"))));
  const timeText =
    time === 5
      ? m(msg("Around the clock"))
      : m(
          msg`${plural({ windowTotal }, { one: part`${{ value: num(windowTotal) }} prompt`, other: part`${{ value: num(windowTotal) }} prompts` })} · ${{ from: hour(from) }}–${{ to: hour(to) }}`,
        );
  const peakText = m(msg`Peak hour · ${{ peakTime: tied > 1 ? m(msg("Tie")) : hour(h) }}`);
  const stats = [
    m(msg("Threads")),
    m(msg("Active days")),
    top ? m(msg("Top model")) : m(msg("Longest streak")),
    m(msg("Peak hour")),
  ].map((s) => s.toUpperCase());
  const values = [
    num(threads),
    num(active),
    top ? modelName(top).replace("Claude ", "") : num(streak),
    tied > 1 ? m(msg("Tie")) : hour(h),
  ];
  const commits = origin?.commitsBeforeBeta ?? 0;
  const betaText =
    era === "Beta"
      ? ""
      : m(
          msg`${plural({ commits }, { one: part`${{ value: num(commits) }} commit before beta`, other: part`${{ value: num(commits) }} commits before beta` })}`,
        );
  const threadText = m(
    msg`${plural({ threads }, { one: part`${{ value: num(threads) }} thread`, other: part`${{ value: num(threads) }} threads` })} · ${{ machines }}`,
  );
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  }).format(mobile / total);
  const pct = m(msg`${{ percent }} of all prompts`);
  const datesText = m(msg`First saved thread · ${{ firstDay }}`);
  const promptCaption = (count: number) =>
    m(
      msg`${plural({ count }, { one: part`${{ value: num(count) }} prompt`, other: part`${{ value: num(count) }} prompts` })}`,
    );
  const prompts = countLines(promptCaption(total), num(total));
  const activeText = m(
    msg`${plural({ active }, { one: part`${{ value: num(active) }} active day`, other: part`${{ value: num(active) }} active days` })}`,
  );
  const activeDays = countLines(activeText, num(active));
  const mobileText = m(
    msg`${plural({ mobile }, { one: part`${{ value: num(mobile) }} mobile prompt`, other: part`${{ value: num(mobile) }} mobile prompts` })}`,
  );
  const mobilePrompts = countLines(mobileText, num(mobile));
  const busiest = m(
    msg`${plural({ days: peaks.length }, { "=1": "Busiest day", other: "Busiest days" })}`,
  );
  const peakCaption = multi
    ? m(
        msg`${plural({ peak }, { one: part`${{ value: num(peak) }} prompt each`, other: part`${{ value: num(peak) }} prompts each` })}`,
      )
    : promptCaption(peak);
  const peakPrompts = countLines(peakCaption, num(peak));
  const maxCount = Math.max(...list.map(([, count]) => count));
  const classOf = m(msg("Class of"));
  const page = (id: Page["id"], bg: string, fg: string, body: string) =>
    result.push({ id, bg, fg, body, portrait: "" });
  page(
    "Cover",
    ink,
    skyBlue,
    trail(715, 89, 1.32, [primary, pink, ink, gold, ink]) +
      t(47, 257, 174, "T3 Code") +
      t(45, 402, 163, "Wrapped") +
      t(49, 577, 171, "2026", gold) +
      label(60, 616, coverCaption, paper),
  );
  if (era)
    page(
      "Your T3 era",
      paper,
      ink,
      draw(8, (i) => circ(882, 305, 210 - i * 16, i % 2 ? primary : ink)) +
        circ(882, 305, 104, gold) +
        t(882, 345, 145, era === "Beta" ? "β" : "α", ink, 900, 0, "middle") +
        t(51, 272, fit(146, classOf, 595), classOf) +
        t(48, 424, fit(era === "Pre-alpha" ? 116 : 177, eraLabel, 595), eraLabel, primary) +
        line(60, 510, datesText) +
        line(60, 552, betaText),
    );
  page(
    "Prompts",
    mint,
    ink,
    draw(17, (i) =>
      group(
        "translate(" +
          (1010 + i * 8) +
          " " +
          (375 - i * 2) +
          ") rotate(" +
          i * 6 +
          ") scale(" +
          (1.61 - i * 0.072) +
          ")",
        star(0, 0, 177, [ink, pink, primary, mint][i % 4] ?? ink, 9),
      ),
    ) +
      t(37, 384, countSize(prompts, 269, 1350), prompts.headline) +
      t(50, 531, fit(124, prompts.label, 655), prompts.label) +
      t(60, 602, 41, threadText),
  );
  const w = 1000 / days.length;
  page(
    "Calendar",
    skyBlue,
    ink,
    t(48, 306, fit(141, activeText, 1000), activeText) +
      t(58, 409, fit(48, streakText, 990), streakText) +
      days
        .map((v, i) => {
          const height = Math.max(4, (v * 94) / peak);
          return rect(
            60 + i * w,
            582 - height,
            w * 0.77,
            height,
            i >= start && i <= finish ? berry : ink,
            4,
          );
        })
        .join("") +
      label(60, 616, dateLabel(first).toUpperCase()) +
      t(1060, 616, 19, dateLabel(last).toUpperCase(), ink, 700, 0.055, "end"),
  );
  const stamp = (idx: number, y: number) =>
    t(
      806,
      y,
      fit(80, dateLabel(peaks[idx] ?? first), 315),
      dateLabel(peaks[idx] ?? first).toUpperCase(),
      ink,
      900,
      -0.06,
      "middle",
    );
  page(
    "Busiest day",
    primary,
    paper,
    star(806, 349, 287, gold, 24) +
      (multi
        ? stamp(0, 298) +
          t(806, 362, 62, "+", ink, 900, 0, "middle") +
          (peaks.length > 2
            ? t(806, 435, 80, num(peaks.length - 1), ink, 900, 0, "middle")
            : stamp(1, 435))
        : stamp(0, 374)) +
      t(60, 184, fit(45, busiest, 450), busiest) +
      t(40, 421, fit(270, peakPrompts.headline, 440), peakPrompts.headline, skyBlue) +
      t(53, 528, fit(68, peakPrompts.label, 455), peakPrompts.label),
  );
  if (pair)
    page(
      "Personality",
      bg,
      fg,
      sky(time, bg, fg) +
        t(48, 250, fit(147, name, 685), name, accent) +
        t(60, 322, 37, timeText, fg, 600, -0.03) +
        line(60, 373, peakText) +
        hours
          .map((v, i) => {
            const height = Math.max(5, (v * 167) / high);
            return rect(
              60 + i * 42,
              564 - height,
              32,
              height,
              v === high ? mark : time === 4 ? primary : accent,
              8,
            );
          })
          .join("") +
        [0, 6, 12, 18, 21]
          .map((j) => label(60 + j * 42, 605, hour(j), j === h ? mark : fg))
          .join(""),
    );
  if (mobile && !unknownSurface)
    page(
      "Mobile",
      lavender,
      ink,
      draw(11, (i) =>
        group(
          `translate(${602 + i * 15} ${160 + i * 5}) rotate(${-23 + i * 3.2} 135 197)`,
          rect(0, 0, 267, 400, ink, 42) +
            rect(7, 7, 253, 386, [pink, gold, primary][i % 3] ?? ink, 36) +
            rect(94, 21, 80, 15, ink, 12) +
            group("translate(59 108) scale(.79)", cursor(ink)),
        ),
      ) +
        t(42, 356, countSize(mobilePrompts, 254, 950), mobilePrompts.headline) +
        t(60, 449, fit(58, mobilePrompts.label, 510), mobilePrompts.label) +
        line(60, 550, pct),
    );
  if (pair?.mix != null)
    page(
      "Models",
      paper,
      ink,
      t(52, 226, fit(117, modelTitle, 1000), modelTitle, primary) +
        list
          .map(
            ([, v], i) =>
              t(
                60,
                350 + i * 83,
                Math.min(32, 510 / (modelLabels[i] ?? "").length),
                modelLabels[i] ?? "",
              ) +
              rect(
                375,
                318 + i * 83,
                (v * 543) / maxCount,
                40,
                [primary, berry, purple, ink][i] ?? ink,
                5,
              ) +
              t(1056, 352 + i * 83, fit(42, num(v), 126), num(v), ink, 800, -0.05, "end"),
          )
          .join(""),
    );
  const title = pair ? m(profile) : "2026";
  page(
    "Recap",
    skyBlue,
    ink,
    trail(744, 122, 1.12, [primary, ink, gold, ink, pink]) +
      t(50, 187, fit(91, title, 688), title) +
      t(45, 356, countSize(prompts, 187, 795), prompts.headline) +
      t(
        62 + Math.min(445, 98 * prompts.headline.length),
        351,
        fit(54, prompts.label, 210),
        prompts.label,
      ) +
      stats
        .map(
          (s, i) =>
            label(60 + (i % 2) * 343, 430 + Math.floor(i / 2) * 106, s) +
            t(
              58 + (i % 2) * 343,
              483 + Math.floor(i / 2) * 106,
              Math.min(47, 520 / (values[i] ?? "").length),
              values[i] ?? "",
            ),
        )
        .join("") +
      t(1060, 622, 19, range, ink, 700, 0.055, "end"),
  );
  const mid = (y: number, z: number, s: string, c: string) =>
    t(195, y, fit(z, s, 343), s, c, 850, -0.055, "middle");
  const info = (y: number, s: string, c = ink) => t(24, y, fit(21, s, 342), s, c, 650, -0.04);
  const tiny = (x: number, y: number, s: string, c = ink) => t(x, y, 12, s, c, 700, 0.04);
  const art = (x: number, y: number, k: number, b: string) =>
    group("translate(" + x + " " + y + ") scale(" + k + ")", b);
  const split = (s: string, y: number, z: number, c: string) =>
    s
      .split(" ")
      .map((part, i) => t(20, y + z * 0.93 * i, fit(z, part, 350), part, c))
      .join("");
  for (const p of result) {
    switch (p.id) {
      case "Cover":
        p.portrait =
          trail(94, 353, 0.74, [primary, pink, ink, gold, ink]) +
          t(20, 160, 85, "T3 Code") +
          t(18, 238, 81, "Wrapped") +
          t(20, 312, 80, "2026", gold) +
          tiny(24, 698, coverCaption, paper);
        break;
      case "Your T3 era":
        p.portrait =
          t(20, 160, fit(88, classOf, 352), classOf) +
          t(18, 251, fit(era === "Pre-alpha" ? 70 : 105, eraLabel, 352), eraLabel, primary) +
          draw(8, (i) => circ(195, 444, 152 - i * 11, i % 2 ? primary : ink)) +
          circ(195, 444, 76, gold) +
          mid(476, 110, era === "Beta" ? "β" : "α", ink) +
          mid(649, 21, datesText, ink) +
          mid(682, 21, betaText, ink);
        break;
      case "Prompts":
        p.portrait =
          t(15, 208, fit(139, prompts.headline, 358), prompts.headline) +
          t(20, 285, fit(75, prompts.label, 350), prompts.label) +
          info(343, threadText) +
          draw(17, (i) =>
            group(
              "translate(" + (191 + 6 * i) + " " + (606 - i * 2) + ") rotate(" + 6 * i + ")",
              star(0, 0, 229 - 10 * i, [ink, pink, primary, mint][i % 4] ?? ink, 9),
            ),
          );
        break;
      case "Calendar":
        p.portrait =
          t(13, 283, countSize(activeDays, 218, 561), activeDays.headline) +
          t(20, 359, fit(62, activeDays.label, 350), activeDays.label) +
          info(408, streakText) +
          days
            .map((n, i) => {
              const height = Math.max(3, (n * 210) / peak);
              return rect(
                24 + (i * 342) / days.length,
                658 - height,
                263 / days.length,
                height,
                i >= start && i <= finish ? berry : ink,
                1,
              );
            })
            .join("") +
          tiny(24, 690, dateLabel(first).toUpperCase()) +
          t(366, 690, 12, dateLabel(last).toUpperCase(), ink, 700, 0.04, "end");
        break;
      case "Busiest day":
        p.portrait =
          mid(118, 32, busiest, paper) +
          mid(258, 172, peakPrompts.headline, skyBlue) +
          mid(323, 43, peakPrompts.label, paper) +
          star(195, 538, 173, gold, 24) +
          mid(multi ? 496 : 552, 47, dateLabel(best).toUpperCase(), ink) +
          (multi
            ? mid(548, 44, "+", ink) +
              mid(
                601,
                47,
                peaks.length > 2
                  ? num(peaks.length - 1)
                  : dateLabel(peaks[1] ?? best).toUpperCase(),
                ink,
              )
            : "");
        break;
      case "Personality":
        p.portrait =
          art(-556, 2, 0.82, sky(time, bg, fg)) +
          split(name, 364, 85, accent) +
          info(500, timeText, fg) +
          info(533, peakText, fg) +
          hours
            .map((v, j) => {
              const height = Math.max(3, (101 * v) / high);
              return rect(
                24 + j * 14.4,
                663 - height,
                11,
                height,
                v === high ? mark : time === 4 ? primary : accent,
                3,
              );
            })
            .join("") +
          [0, 6, 12, 18].map((j) => tiny(24 + j * 14.4, 690, hour(j), fg)).join("");
        break;
      case "Mobile":
        p.portrait =
          t(16, 211, countSize(mobilePrompts, 159, 567), mobilePrompts.headline) +
          t(22, 278, fit(46, mobilePrompts.label, 350), mobilePrompts.label) +
          info(328, pct) +
          art(
            -341,
            295,
            0.65,
            draw(11, (i) =>
              group(
                `translate(${602 + i * 15} ${160 + i * 5}) rotate(${-23 + i * 3.2} 135 197)`,
                rect(0, 0, 267, 400, ink, 42) +
                  rect(7, 7, 253, 386, [pink, gold, primary][i % 3] ?? ink, 36) +
                  rect(94, 21, 80, 15, ink, 12) +
                  group("translate(59 108) scale(.79)", cursor(ink)),
              ),
            ),
          );
        break;
      case "Models":
        p.portrait =
          split(modelTitle, 162, 96, primary) +
          list
            .map(
              (m, i) =>
                t(
                  24,
                  331 + i * 99,
                  fit(21, modelLabels[i] ?? "", 230),
                  modelLabels[i] ?? "",
                  ink,
                  650,
                ) +
                t(366, 331 + i * 99, 23, num(m[1]), ink, 800, -0.05, "end") +
                rect(
                  24,
                  350 + i * 99,
                  (342 * m[1]) / maxCount,
                  26,
                  [primary, berry, purple, ink][i] ?? ink,
                  4,
                ),
            )
            .join("");
        break;
      case "Recap":
        p.portrait =
          art(245, 110, 0.36, trail(0, 0, 1.12, [primary, ink, gold, ink, pink])) +
          title
            .split(" ")
            .map((s, i) => t(19, 163 + i * 65, fit(69, s, 218), s))
            .join("") +
          t(15, 382, fit(122, prompts.headline, 350), prompts.headline) +
          t(23, 445, 41, prompts.label) +
          stats
            .map(
              (s, j) =>
                tiny(24 + (j % 2) * 182, 507 + Math.floor(j / 2) * 82, s) +
                t(
                  24 + (j % 2) * 182,
                  543 + Math.floor(j / 2) * 82,
                  Math.min(32, 285 / (values[j] ?? "").length),
                  values[j] ?? "",
                ),
            )
            .join("") +
          tiny(24, 695, range);
        break;
    }
  }

  return result.map((p, i) => ({
    id: p.id,
    bg: p.bg,
    fg: p.fg,
    description: Array.from(p.body.matchAll(/<text [^>]*>(.*?)<\/text>/g), (match) => match[1])
      .filter(Boolean)
      .join(" · ")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&"),
    desktop: slide(p, i, result.length, false),
    mobile: slide(p, i, result.length, true),
  }));
}
const motion = `<style>
@media (prefers-reduced-motion:no-preference) {
  @keyframes rise {from {opacity:0;translate:0 22px}}
  @keyframes burst {from {rotate:-32deg;scale:.3;opacity:0}}
  @keyframes grow {from {scale:1 0}}
  @keyframes extend {from {scale:0 1}}
  text, g {animation:rise .52s cubic-bezier(.2,.8,.2,1) backwards}
  g:nth-of-type(3n+2),text:nth-of-type(2) {animation-delay:80ms}
  g:nth-of-type(3n),text:nth-of-type(3) {animation-delay:160ms}
  circle, polygon {transform-box:fill-box;transform-origin:center;animation:burst .68s ease-out backwards}
  svg>rect:not(:first-child) {transform-box:fill-box;transform-origin:bottom;animation:grow .65s ease-out backwards}
  svg[data-models]>rect:not(:first-child) {animation-name:extend;transform-origin:left}
}
</style>`;

function slide({ id, bg, fg, body, portrait }: Page, i: number, count: number, phone: boolean) {
  if (phone)
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 390 740" style="color:${fg};background:${bg}" data-slide="${i}"${id === "Models" ? ' data-models="true"' : ""}>${rect(0, 0, 390, 740, bg)}${portrait}${group("translate(18 16) scale(.35)", logo)}${t(61, 43, 12, "WRAPPED 2026", fg, 700, 0.045)}${t(366, 43, 12, "0" + (i + 1) + " / 0" + count, fg, 700, 0.045, "end")}${motion}</svg>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1120 660" style="color:${fg};background:${bg}" data-slide="${i}"${id === "Models" ? ' data-models="true"' : ""}>${rect(0, 0, 1120, 660, bg)}${body}${group("translate(54 18) scale(.55)", logo)}${label(124, 59, "WRAPPED 2026")}${i === 0 || i === count - 1 ? "" : label(989, 59, "0" + (i + 1) + " / 0" + count)}${motion}</svg>`;
}

// Optional slides can appear or disappear while an environment reconnects.
export function wrappedPosition(
  pages: ReturnType<typeof wrappedSlides>,
  current: string | undefined,
) {
  // If a selected slide disappears, continue at the next available slide in story order.
  const selected = slideOrder.findIndex((id) => id === current);
  const index = Math.max(
    0,
    pages.findIndex((p) => slideOrder.indexOf(p.id) >= selected),
  );
  return {
    index,
    page: pages[index],
    previous: pages[Math.max(0, index - 1)]?.id ?? current,
    next: pages[index + 1]?.id ?? pages[0]?.id ?? current,
  };
}
export function wrappedStatus(
  ready: number,
  expected: number,
  pending: boolean,
  empty: boolean,
  m: M,
) {
  if (pending) return m(msg("Loading…"));
  if (!ready) return m(msg("No machines available for Wrapped."));
  const coverage =
    ready < expected
      ? m(
          msg`Partial history · ${{ ready }}/${plural({ expected }, { one: part`${{ expected }} machine`, other: part`${{ expected }} machines` })}`,
        )
      : "";
  return [coverage, empty ? m(msg("No saved prompts in 2026.")) : ""].filter(Boolean).join(" · ");
}
export function wrappedFrame(
  page: ReturnType<typeof wrappedSlides>[number] | undefined,
  width: number,
  height: number,
) {
  const wide = width >= height;
  const svg = wide ? page?.desktop : page?.mobile;
  const html = page
    ? `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}svg{display:block;width:100%;height:100vh}</style></head><body><div role="img" aria-labelledby="caption"><span id="caption" hidden>${escapeText(page.description)}</span>${svg}</div></body></html>`
    : "";
  return { source: { html } };
}

export const wrappedFileName = "T3-Wrapped-2026.png";

// The animated SVG starts with invisible text. Export the static portrait at 3x resolution.
export function wrappedShareImage(portrait: string) {
  const svg = portrait.replace(motion, "").replace("<svg ", '<svg width="1170" height="2220" ');
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}

export function wrappedShareSource(portrait: string) {
  return {
    html: `<!doctype html><meta name="viewport" content="width=device-width"><script>
  const send = value => window.ReactNativeWebView.postMessage(value);
  const image = new Image();
  image.onerror = () => send("");
  image.onload = () => {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      canvas.getContext("2d").drawImage(image, 0, 0);
      send(canvas.toDataURL("image/png").split(",")[1]);
    } catch { send(""); }
  };
  image.src = "${wrappedShareImage(portrait)}";
  </script>`,
  };
}
