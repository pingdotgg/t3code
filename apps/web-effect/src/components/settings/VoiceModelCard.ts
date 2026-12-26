import type { SpeechBenchmarkTier } from "@t3tools/contracts/speech";
import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";
import { type SpeechRecommendationRole, speechModelDownloadPercent } from "@t3tools/shared/speech";
import { msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import { AudioLines, Check, Download, Languages, Star, Trash2, Unplug, X } from "lucide";

import type { CoreSpeechModel } from "../../domain/settings/CoreSettingsDomain.ts";
import { Badge, Button, LucideIcon, Tooltip } from "../../ui/index.ts";
import { formatBenchmarkNumber, formatModelSize, languageLabel } from "./voiceModelBrowserLogic.ts";

// apps/web's ModelCard and ModelBenchmarks (VoiceSettingsPanel.tsx, SpeechModelComparison.tsx).

/** A badge naming what a model is good at; its tooltip says why (a `title`: src/ui's Tooltip takes only buttons). */
const ModelBadge = <Msg>(h: Html.H<Msg>, icon: View.Input<Msg>, label: string, tooltip: string) =>
  Badge(h, { variant: "outline" }).attr("title", tooltip).children(icon, label);

/** Grades per compared language, then the reference speed, then plain facts. */
export const modelBenchmarks = <Msg>(
  h: Html.H<Msg>,
  m: M,
  locale: string,
  options: {
    readonly model: CoreSpeechModel;
    readonly languages: ReadonlyArray<string>;
    readonly tier: SpeechBenchmarkTier | undefined;
    readonly facts: ReadonlyArray<string>;
  },
) => {
  const { model } = options;
  const data = model.benchmark;
  const seconds = options.tier === undefined ? undefined : data?.secondsPer30s[options.tier];
  const first = model.languages.find((code) => data?.accuracy[code]) ?? model.languages[0];
  const visible =
    data === undefined
      ? []
      : options.languages.length > 0
        ? options.languages
        : first === undefined
          ? []
          : [first];
  const strong = (text: string) => h.strong.class("font-medium text-foreground").children(text);
  return h.div
    .class("mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums")
    .children(
      visible.map((code) => {
        const score = data?.accuracy[code];
        const language = languageLabel(code, locale);
        return h.span
          .key(code)
          .children(
            score
              ? [
                  `${language}: `,
                  strong(score.grade),
                  ` ${m(msg`(${{ error: formatBenchmarkNumber(score.errorPercent, locale) }}% error)`)}`,
                ]
              : m(msg`${{ language }}: not benchmarked`),
          );
      }),
      data === undefined
        ? null
        : h.span
            .key("speed")
            .children(
              seconds === undefined
                ? m(msg("Speed: update server for this benchmark"))
                : seconds === null
                  ? m(msg("Speed: not benchmarked"))
                  : [
                      `${m(msg("Speed:"))} `,
                      strong(`${formatBenchmarkNumber(seconds, locale)} s`),
                      " / 30 s",
                    ],
            ),
      options.facts.map((fact) => h.span.key(`fact:${fact}`).children(fact)),
    );
};

export interface ModelCardOptions<Msg, R = never> {
  readonly model: CoreSpeechModel;
  readonly comparisonLanguages: ReadonlyArray<string>;
  readonly recommendation: SpeechRecommendationRole | undefined;
  readonly benchmarkTier: SpeechBenchmarkTier | undefined;
  readonly busy: boolean;
  readonly canCancel: boolean;
  readonly onDownload: Msg;
  readonly onSelect: Msg;
  readonly onCancel: Msg;
  readonly onDelete: Msg;
  readonly testControls?: View.Input<Msg, R> | undefined;
  /** Keeps the controls under the text, so a live test never squeezes the model's details. */
  readonly stacked?: boolean | undefined;
  readonly children?: View.Input<Msg, R> | undefined;
}

export const modelCard = <Msg, R = never>(
  h: Html.H<Msg>,
  m: M,
  locale: string,
  options: ModelCardOptions<Msg, R>,
) => {
  const { model } = options;
  const removeLabel = model.linkedFrom
    ? m(msg`Stop using your ${{ name: model.name }} file; the file stays on disk`)
    : m(msg`Delete ${{ name: model.name }}`);
  const downloading = model.state === "downloading" || model.state === "verifying";
  const percent = speechModelDownloadPercent(model.downloaded ?? 0, model.size);
  const icon = (node: Parameters<typeof LucideIcon>[1]) =>
    LucideIcon(h, node, { size: 12 }).attr("class", "mr-1 size-3");
  const facts = [
    ...(model.languages.length > 1
      ? [
          m(
            msg`${plural(
              { count: model.languages.length },
              {
                one: part`${{ count: model.languages.length }} language`,
                other: part`${{ count: model.languages.length }} languages`,
              },
            )}`,
          ),
        ]
      : model.benchmark
        ? []
        : [languageLabel(model.languages[0] ?? "", locale)]),
    formatModelSize(model.size, locale),
  ];
  return h.div.class("@container/model px-3 py-3").children(
    h.div
      .class(
        "flex flex-col gap-2.5",
        options.stacked
          ? ""
          : "@min-[28rem]/model:flex-row @min-[28rem]/model:items-start @min-[28rem]/model:gap-4",
      )
      .children(
        h.div.class("min-w-0 flex-1").children(
          h.div.class("flex flex-wrap items-center gap-1.5").children(
            h.span.class("text-sm font-medium leading-5").children(model.name),
            options.recommendation === undefined
              ? null
              : ModelBadge(
                  h,
                  icon(Star),
                  options.recommendation === "recommended"
                    ? m(msg("Recommended"))
                    : options.recommendation === "faster"
                      ? m(
                          msg({
                            context: "speech model badge, quicker than Recommended",
                          })`Faster`,
                        )
                      : m(msg("More accurate")),
                  options.recommendation === "recommended"
                    ? m(
                        msg(
                          "Balanced accuracy and speed for your selected languages on Handy’s reference benchmarks.",
                        ),
                      )
                    : options.recommendation === "faster"
                      ? m(
                          msg(
                            "Quicker than Recommended on this reference tier, with useful accuracy.",
                          ),
                        )
                      : m(
                          msg(
                            "Higher accuracy with a longer reference processing budget for your selected languages.",
                          ),
                        ),
                ),
            model.supportsStreaming
              ? ModelBadge(
                  h,
                  icon(AudioLines),
                  m(msg({ context: "speech model capability" })`Streaming`),
                  m(msg("This model can transcribe speech while you record.")),
                )
              : null,
            model.supportsTranslation
              ? ModelBadge(
                  h,
                  icon(Languages),
                  m(msg("Translate")),
                  m(
                    msg(
                      "Can write English text from speech in another language. Turn on Translate to English to use it.",
                    ),
                  ),
                )
              : null,
          ),
          model.description
            ? h.p
                .class("mt-0.5 text-xs leading-normal text-muted-foreground")
                .children(model.description)
            : null,
          model.linkedFrom
            ? h.p
                .class("mt-0.5 break-all text-2xs text-muted-foreground")
                .children(m(msg`Using your file at ${{ path: model.linkedFrom }}`))
            : null,
          modelBenchmarks(h, m, locale, {
            model,
            languages: options.comparisonLanguages,
            tier: options.benchmarkTier,
            facts,
          }),
          downloading
            ? h.div.class("mt-2").children(
                h.div
                  .attr("role", "progressbar")
                  .attr("aria-label", m(msg`${{ name: model.name }} download progress`))
                  .attr("aria-valuemin", "0")
                  .attr("aria-valuemax", "100")
                  .attr("aria-valuenow", String(percent))
                  .class("h-1 overflow-hidden rounded-full bg-muted forced-colors:border")
                  .children(
                    h.div
                      .class(
                        "h-full bg-primary transition-[width] duration-200 forced-colors:bg-[Highlight]",
                      )
                      .attr("style", `width:${percent}%`),
                  ),
                h.p
                  .class("mt-1 text-2xs text-muted-foreground")
                  .children(
                    model.state === "verifying"
                      ? m(msg("Verifying download…"))
                      : m(msg`${{ percent }}% downloaded`),
                  ),
              )
            : null,
        ),
        h.div.class("flex max-w-full shrink-0 flex-wrap items-center gap-1.5").children(
          options.testControls ?? null,
          downloading
            ? Button(h, {
                size: "icon-sm",
                variant: "outline",
                disabled: !options.canCancel,
                onPress: options.onCancel,
              })
                .attr("aria-label", m(msg`Cancel ${{ name: model.name }} download`))
                .children(LucideIcon(h, X, { size: 14 }).attr("class", "size-3.5"))
            : model.state === "downloadable"
              ? Button(h, {
                  size: "sm",
                  variant: "outline",
                  disabled: options.busy,
                  onPress: options.onDownload,
                }).children(LucideIcon(h, Download, { size: 16 }), m(msg("Download")))
              : model.active
                ? Button(h, { size: "sm", variant: "secondary", disabled: true }).children(
                    LucideIcon(h, Check, { size: 16 }),
                    m(msg("Selected")),
                  )
                : Button(h, {
                    size: "sm",
                    variant: "outline",
                    disabled: options.busy,
                    onPress: options.onSelect,
                  }).children(m(msg("Use model"))),
          model.state === "installed"
            ? Tooltip.Trigger(h, {
                key: `delete-${model.id}`,
                label: removeLabel,
                render: (trigger) =>
                  Button(h, {
                    element: trigger(h.button),
                    size: "icon-sm",
                    variant: "outline",
                    disabled: options.busy,
                    onPress: options.onDelete,
                  })
                    .attr("aria-label", removeLabel)
                    .children(LucideIcon(h, model.linkedFrom ? Unplug : Trash2, { size: 16 })),
              })
            : null,
        ),
      ),
    options.children ?? null,
  );
};
