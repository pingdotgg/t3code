import { speechLanguageLabel } from "@t3tools/client-runtime/speech-model-search";
import type { EnvironmentSpeechModel, SpeechBenchmarkTier } from "@t3tools/contracts/speech";
import { part, plural, T, useGT, useLocale, Var } from "gt-react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { compareLanguageLabels } from "./SpeechLanguageSelect";

export function useSpeechModelSizeFormatter() {
  const locale = useFormattingLocale();
  return (bytes: number) => {
    const megabytes = bytes / 1024 / 1024;
    return megabytes >= 1024
      ? `${(megabytes / 1024).toLocaleString(locale, { maximumFractionDigits: 1 })} GB`
      : `${Math.round(megabytes).toLocaleString(locale)} MB`;
  };
}

const commonLanguages = [
  "en",
  "zh",
  "hi",
  "es",
  "fr",
  "bn",
  "pt",
  "id",
  "ur",
  "ru",
  "de",
  "ja",
  "mr",
  "vi",
  "te",
  "sw",
  "ha",
  "tr",
  "tl",
  "ta",
  "jw",
  "ko",
  "am",
  "th",
  "it",
  "gu",
  "kn",
  "yo",
];

export function orderSpeechLanguages(
  languages: readonly string[],
  preferred: readonly string[],
  locale = "en",
) {
  const order = [...new Set([...preferred, ...commonLanguages])];
  const rank = new Map(order.map((code, index) => [code, index]));
  return languages.toSorted(
    (left, right) =>
      (rank.get(left) ?? order.length) - (rank.get(right) ?? order.length) ||
      compareLanguageLabels(left, right, locale),
  );
}

/** Recommendations weigh several languages by this same mean. */
const geometricMean = (values: readonly number[]) =>
  Math.exp(values.reduce((sum, value) => sum + Math.log(value), 0) / values.length);

export interface SpeechModelMeasure {
  /** Percent of words it gets wrong across the chosen languages. */
  readonly error: number;
  /** Seconds to transcribe half a minute of speech. */
  readonly seconds: number;
}

/** How a model did on the reference hardware, or null unless every chosen language was measured. */
export function measureSpeechModel(
  model: EnvironmentSpeechModel,
  languages: readonly string[],
  tier: SpeechBenchmarkTier | undefined,
): SpeechModelMeasure | null {
  const seconds = tier === undefined ? undefined : model.benchmark?.secondsPer30s[tier];
  if (seconds == null || seconds <= 0) return null;
  const measured = model.languages.find((code) => model.benchmark?.accuracy[code]);
  const compared = languages.length > 0 ? languages : measured ? [measured] : [];
  const errors = compared.flatMap((code) => {
    const error = model.benchmark?.accuracy[code]?.errorPercent;
    return error === undefined ? [] : [Math.max(error, 0.1)];
  });
  if (errors.length === 0 || errors.length < compared.length) return null;
  return { error: geometricMean(errors), seconds };
}

/** Smaller differences than these are noise in a reference benchmark. */
const SAME_ERROR = 0.1;
const SAME_SPEED = 1.25;

/** One line on what changes if the person moves from the model they use to another. */
export function useSpeechModelComparison() {
  const gt = useGT();
  const locale = useFormattingLocale();
  const language = useLocale();
  const times = new Intl.NumberFormat(locale, { maximumSignificantDigits: 2 });
  return (other: SpeechModelMeasure, current: SpeechModelMeasure) => {
    const mistakes = other.error / current.error;
    const speedup = current.seconds / other.seconds;
    const sameAccuracy = Math.abs(mistakes - 1) <= SAME_ERROR;
    const sameSpeed = speedup < SAME_SPEED && speedup > 1 / SAME_SPEED;
    if (sameAccuracy && sameSpeed) return gt`About the same as yours`;
    const percent = Math.round(Math.abs(mistakes - 1) * 100);
    const accuracy = sameAccuracy
      ? gt`Same accuracy`
      : mistakes < 1
        ? gt`${{ percent }}% fewer mistakes`
        : mistakes < 2
          ? gt`${{ percent }}% more mistakes`
          : gt`${{ times: times.format(mistakes) }}× the mistakes`;
    const speed = sameSpeed
      ? gt`same speed`
      : speedup > 1
        ? gt`${{ times: times.format(speedup) }}× faster`
        : gt`${{ times: times.format(1 / speedup) }}× slower`;
    return new Intl.ListFormat(language, { type: "unit" }).format([accuracy, speed]);
  };
}

/** The line's own figures and whatever else it leaves out. */
export function ModelDetails(props: {
  description?: string | undefined;
  languages: readonly string[];
  linkedFrom?: string | undefined;
  measure?: SpeechModelMeasure | null;
  tier?: SpeechBenchmarkTier | undefined;
  streaming?: boolean;
  translation?: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const formattingLocale = useFormattingLocale();
  const { languages, measure } = props;
  const accuracy = new Intl.NumberFormat(formattingLocale, {
    style: "percent",
    maximumFractionDigits: 1,
  });
  const times = new Intl.NumberFormat(formattingLocale, { maximumSignificantDigits: 2 });
  return (
    <div className="flex max-w-64 flex-col gap-1 text-pretty">
      {props.description ? <p>{props.description}</p> : null}
      {measure ? (
        <p>
          {gt`${{ accuracy: accuracy.format(Math.max(0, 1 - measure.error / 100)) }} accurate and ${{ times: times.format(30 / measure.seconds) }}× faster than speech on a reference ${{ tier: props.tier === "cpu" ? "CPU" : "GPU" }}, not on yours`}
        </p>
      ) : null}
      {languages.length > 5 ? (
        <p>
          {gt`${plural(
            { count: languages.length },
            {
              one: part`${{ count: languages.length }} language`,
              other: part`${{ count: languages.length }} languages`,
            },
          )}`}
        </p>
      ) : languages.length > 0 ? (
        <p>
          {new Intl.ListFormat(locale).format(
            languages.map((code) => speechLanguageLabel(code, locale)),
          )}
        </p>
      ) : null}
      {props.streaming ? <p>{gt`This model can transcribe speech while you record.`}</p> : null}
      {props.translation ? (
        <p>{gt`Can write English text from speech in another language. Turn on Translate to English to use it.`}</p>
      ) : null}
      {props.linkedFrom ? (
        <p className="break-all">
          <T>
            Using your file at <Var>{props.linkedFrom}</Var>
          </T>
        </p>
      ) : null}
    </div>
  );
}
